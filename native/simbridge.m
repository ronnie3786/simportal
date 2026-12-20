// simbridge: per-device bridge between one booted iOS Simulator and the simportal server.
//
// Video: reads the simulator's main-display framebuffer IOSurface (CoreSimulator, private)
// and encodes it as H.264 (VideoToolbox) and/or JPEG. Changes are detected by polling the
// IOSurface seed, so no Simulator.app window or Screen Recording permission is needed.
//
// Input: DTUHID on CoreSimulator 1155.4+, legacy Indigo on older toolchains (private).
//
// SAFETY: never register CoreSimulator/ROCK callbacks (registerScreenCallbacks...,
// registerCallbackWithUUID:...). A block whose signature doesn't exactly match what
// SimRenderServer invokes crashes the shared render server, which takes booted
// simulators down with it. Polling is slower in theory and safe in practice.
//
// Wire protocol
//   stdin : one JSON command per line, e.g. {"cmd":"tap","x":0.5,"y":0.5,"id":7}
//   stdout: packets [u8 type][u32 BE length][payload]
//     0x01 JSON event (UTF-8)
//     0x02 H.264 config  [u16 codecLen][codec ASCII][u16 width][u16 height][avcC]
//     0x03 H.264 frame   [u8 flags(bit0=key)][u64 timestampUs][AVCC NAL units]
//     0x04 JPEG frame    [u64 timestampUs][u16 width][u16 height][JPEG]
//     0x05 image reply   [u32 requestId][PNG or JPEG]

#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreMedia/CoreMedia.h>
#import <VideoToolbox/VideoToolbox.h>
#import <CoreImage/CoreImage.h>
#import <ImageIO/ImageIO.h>
#import <objc/runtime.h>
#import <objc/message.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <signal.h>
#import <os/lock.h>
#import <unistd.h>
#import <math.h>
#import "dtuhid.h"

#pragma mark - Private API shapes

typedef void *(*IndigoMouseFn)(CGPoint *point, CGPoint *point2, uint32_t target, uint64_t eventType, CGSize size, uint64_t edge);
typedef void *(*IndigoButtonFn)(uint32_t keyCode, uint32_t op, uint32_t target);
typedef void *(*IndigoKeyboardFn)(uint32_t usage, uint32_t op);

enum { kEventDown = 1, kEventUp = 2, kEventDragged = 6 };           // NSEventType values
enum { kOpDown = 1, kOpUp = 2 };                                    // IndigoHIDButtonOp
enum { kTargetDigitizer = 0x32, kTargetHardware = 0x33 };           // IndigoHIDTarget
enum { kSimDeviceStateBooted = 3 };

static IndigoMouseFn gIndigoMouse;
static IndigoButtonFn gIndigoButton;
static IndigoKeyboardFn gIndigoKeyboard;

#define MSG(obj, sel) ((id(*)(id, SEL))objc_msgSend)((obj), NSSelectorFromString(sel))

#pragma mark - Output

static dispatch_queue_t gOutQueue;
static volatile int64_t gPendingOutBytes;

static void writeAll(const void *buf, size_t len) {
  const uint8_t *p = buf;
  while (len > 0) {
    ssize_t n = write(STDOUT_FILENO, p, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      exit(0); // server went away
    }
    p += n; len -= (size_t)n;
  }
}

static void emitPacket(uint8_t type, NSData *payload) {
  int64_t size = (int64_t)payload.length + 5;
  __atomic_add_fetch(&gPendingOutBytes, size, __ATOMIC_SEQ_CST);
  dispatch_async(gOutQueue, ^{
    uint8_t header[5];
    uint32_t len = (uint32_t)payload.length;
    header[0] = type;
    header[1] = (len >> 24) & 0xff; header[2] = (len >> 16) & 0xff;
    header[3] = (len >> 8) & 0xff;  header[4] = len & 0xff;
    writeAll(header, 5);
    writeAll(payload.bytes, payload.length);
    __atomic_sub_fetch(&gPendingOutBytes, size, __ATOMIC_SEQ_CST);
  });
}

static void emitEvent(NSDictionary *event) {
  NSData *json = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
  if (json) emitPacket(0x01, json);
}

static void emitDone(id reqId, NSString *error) {
  if (!reqId || reqId == [NSNull null]) return;
  NSMutableDictionary *e = [@{@"event": @"done", @"id": reqId, @"ok": @(error == nil)} mutableCopy];
  if (error) e[@"error"] = error;
  emitEvent(e);
}

static void appendU16(NSMutableData *d, uint16_t v) { uint8_t b[2] = {v >> 8, v & 0xff}; [d appendBytes:b length:2]; }
static void appendU32(NSMutableData *d, uint32_t v) { uint8_t b[4] = {v >> 24, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff}; [d appendBytes:b length:4]; }
static void appendU64(NSMutableData *d, uint64_t v) { for (int i = 7; i >= 0; i--) { uint8_t b = (v >> (i * 8)) & 0xff; [d appendBytes:&b length:1]; } }

static uint64_t nowUs(void) {
  static mach_timebase_info_data_t tb;
  if (tb.denom == 0) mach_timebase_info(&tb);
  return mach_absolute_time() * tb.numer / tb.denom / 1000;
}

#pragma mark - Device

static id gDevice;
static NSString *gUDID;
static id gScreenDescriptor;

static NSString *developerDir(void) {
  NSString *env = NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"];
  if (env.length) return env;
  NSTask *t = [NSTask new];
  t.launchPath = @"/usr/bin/xcode-select";
  t.arguments = @[@"-p"];
  NSPipe *pipe = [NSPipe pipe];
  t.standardOutput = pipe;
  [t launch];
  [t waitUntilExit];
  NSString *out = [[NSString alloc] initWithData:[pipe.fileHandleForReading readDataToEndOfFile] encoding:NSUTF8StringEncoding];
  out = [out stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  return out.length ? out : @"/Applications/Xcode.app/Contents/Developer";
}

static NSString *gSimulatorKitPath;

/** SimulatorKit lives in Developer/Library/PrivateFrameworks up to Xcode 26 and in SharedFrameworks from Xcode 27. */
static NSString *simulatorKitPath(void) {
  NSString *dev = developerDir();
  NSArray *candidates = @[
    [dev stringByAppendingPathComponent:@"Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"],
    [dev stringByAppendingPathComponent:@"../SharedFrameworks/SimulatorKit.framework/SimulatorKit"],
  ];
  for (NSString *path in candidates) {
    if ([NSFileManager.defaultManager fileExistsAtPath:path]) return path.stringByStandardizingPath;
  }
  return nil;
}

static NSString *loadFrameworks(void) {
  if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW)) {
    return [NSString stringWithFormat:@"CoreSimulator: %s", dlerror()];
  }
  gSimulatorKitPath = simulatorKitPath();
  if (!gSimulatorKitPath) return [NSString stringWithFormat:@"SimulatorKit not found in %@", developerDir()];
  void *h = dlopen(gSimulatorKitPath.fileSystemRepresentation, RTLD_NOW);
  if (!h) return [NSString stringWithFormat:@"SimulatorKit: %s", dlerror()];
  gIndigoMouse = (IndigoMouseFn)dlsym(h, "IndigoHIDMessageForMouseNSEvent");
  gIndigoButton = (IndigoButtonFn)dlsym(h, "IndigoHIDMessageForButton");
  gIndigoKeyboard = (IndigoKeyboardFn)dlsym(h, "IndigoHIDMessageForKeyboardArbitrary");
  if (!NSClassFromString(@"SimServiceContext")) return @"SimServiceContext class missing";
  if (SPUsesDTUHID()) return SPDTUHIDCompatibilityError();
  if (!gIndigoMouse || !gIndigoButton || !gIndigoKeyboard) return @"IndigoHID symbols missing from SimulatorKit";
  if (!NSClassFromString(@"_TtC12SimulatorKit24SimDeviceLegacyHIDClient")) return @"SimDeviceLegacyHIDClient class missing";
  return nil;
}

static id findDevice(NSString *udid, NSString **error) {
  NSError *err = nil;
  id ctx = ((id(*)(id, SEL, id, NSError **))objc_msgSend)(NSClassFromString(@"SimServiceContext"),
      NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:"), developerDir(), &err);
  if (!ctx) { *error = [NSString stringWithFormat:@"service context: %@", err]; return nil; }
  id set = ((id(*)(id, SEL, NSError **))objc_msgSend)(ctx, NSSelectorFromString(@"defaultDeviceSetWithError:"), &err);
  if (!set) { *error = [NSString stringWithFormat:@"device set: %@", err]; return nil; }
  for (id d in MSG(set, @"devices")) {
    if ([[MSG(d, @"UDID") UUIDString] caseInsensitiveCompare:udid] == NSOrderedSame) return d;
  }
  *error = [NSString stringWithFormat:@"no simulator with UDID %@", udid];
  return nil;
}

static long deviceState(void) {
  return ((long(*)(id, SEL))objc_msgSend)(gDevice, NSSelectorFromString(@"state"));
}

static id findMainScreenDescriptor(void) {
  id io = MSG(gDevice, @"io");
  for (id port in MSG(io, @"ioPorts")) {
    id desc = MSG(port, @"descriptor");
    if (![desc respondsToSelector:NSSelectorFromString(@"framebufferSurface")]) continue;
    id state = MSG(desc, @"state");
    if (![state respondsToSelector:NSSelectorFromString(@"displayClass")]) continue;
    unsigned short displayClass = ((unsigned short(*)(id, SEL))objc_msgSend)(state, NSSelectorFromString(@"displayClass"));
    if (displayClass == 0) return desc;
  }
  return nil;
}

#pragma mark - Capture + encode

static dispatch_queue_t gCaptureQueue;
static IOSurfaceRef gSurface;
static CVPixelBufferRef gSourceBuffer;
static uint32_t gLastSeed;
static uint64_t gLastChangeUs, gLastEncodeUs, gLastSurfaceCheckUs;
static int gRefinesDone = 99;
static BOOL gForceKeyframe;

static BOOL gWantH264, gWantJPEG;
static double gH264Scale = 1.0, gJPEGScale = 0.5, gJPEGQuality = 0.7;
static int gMaxFPS = 60, gBitrate = 0;

static VTCompressionSessionRef gEncoder;
static VTPixelTransferSessionRef gTransfer;
static CVPixelBufferPoolRef gH264Pool, gJPEGPool;
static int gEncW, gEncH, gJpegW, gJpegH;
static CMFormatDescriptionRef gLastFormat; // guarded by gFormatLock (encoder callbacks run off-queue)
static os_unfair_lock gFormatLock = OS_UNFAIR_LOCK_INIT;

static void resetLastFormat(void) {
  os_unfair_lock_lock(&gFormatLock);
  if (gLastFormat) { CFRelease(gLastFormat); gLastFormat = NULL; }
  os_unfair_lock_unlock(&gFormatLock);
}
static CIContext *gCIContext;

static void releaseEncoders(void) {
  if (gEncoder) { VTCompressionSessionInvalidate(gEncoder); CFRelease(gEncoder); gEncoder = NULL; }
  if (gH264Pool) { CVPixelBufferPoolRelease(gH264Pool); gH264Pool = NULL; }
  if (gJPEGPool) { CVPixelBufferPoolRelease(gJPEGPool); gJPEGPool = NULL; }
  resetLastFormat();
}

static CVPixelBufferPoolRef makePool(int w, int h, OSType format) {
  NSDictionary *attrs = @{
    (id)kCVPixelBufferPixelFormatTypeKey: @(format),
    (id)kCVPixelBufferWidthKey: @(w),
    (id)kCVPixelBufferHeightKey: @(h),
    (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
  };
  CVPixelBufferPoolRef pool = NULL;
  CVPixelBufferPoolCreate(NULL, NULL, (__bridge CFDictionaryRef)attrs, &pool);
  return pool;
}

static int evenDim(double v) { int n = (int)lround(v / 2.0) * 2; return n < 2 ? 2 : n; }

static void h264Output(void *refcon, void *frameRef, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
  if (status != noErr || !sample || !CMSampleBufferDataIsReady(sample)) return;
  CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sample);
  os_unfair_lock_lock(&gFormatLock);
  BOOL newFormat = fmt && (!gLastFormat || !CMFormatDescriptionEqual(fmt, gLastFormat));
  if (newFormat) {
    if (gLastFormat) CFRelease(gLastFormat);
    gLastFormat = (CMFormatDescriptionRef)CFRetain(fmt);
  }
  os_unfair_lock_unlock(&gFormatLock);
  if (newFormat) {
    NSDictionary *atoms = (__bridge NSDictionary *)CMFormatDescriptionGetExtension(fmt, kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms);
    NSData *avcC = atoms[@"avcC"];
    if (avcC.length >= 4) {
      const uint8_t *b = avcC.bytes;
      NSString *codec = [NSString stringWithFormat:@"avc1.%02x%02x%02x", b[1], b[2], b[3]];
      CMVideoDimensions dim = CMVideoFormatDescriptionGetDimensions(fmt);
      NSMutableData *p = [NSMutableData data];
      NSData *codecData = [codec dataUsingEncoding:NSASCIIStringEncoding];
      appendU16(p, (uint16_t)codecData.length);
      [p appendData:codecData];
      appendU16(p, (uint16_t)dim.width);
      appendU16(p, (uint16_t)dim.height);
      [p appendData:avcC];
      emitPacket(0x02, p);
    }
  }
  BOOL key = YES;
  CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
  if (attachments && CFArrayGetCount(attachments) > 0) {
    CFDictionaryRef a = CFArrayGetValueAtIndex(attachments, 0);
    key = !CFDictionaryContainsKey(a, kCMSampleAttachmentKey_NotSync);
  }
  CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
  size_t length = CMBlockBufferGetDataLength(block);
  NSMutableData *p = [NSMutableData dataWithCapacity:length + 9];
  uint8_t f = key ? 1 : 0;
  [p appendBytes:&f length:1];
  appendU64(p, nowUs());
  NSUInteger off = p.length;
  [p setLength:off + length];
  CMBlockBufferCopyDataBytes(block, 0, length, (uint8_t *)p.mutableBytes + off);
  emitPacket(0x03, p);
}

static BOOL ensureH264Encoder(int srcW, int srcH) {
  int w = evenDim(srcW * gH264Scale), h = evenDim(srcH * gH264Scale);
  if (gEncoder && w == gEncW && h == gEncH) return YES;
  if (gEncoder) { VTCompressionSessionInvalidate(gEncoder); CFRelease(gEncoder); gEncoder = NULL; }
  if (gH264Pool) { CVPixelBufferPoolRelease(gH264Pool); gH264Pool = NULL; }
  resetLastFormat();
  NSDictionary *spec = @{(id)kVTVideoEncoderSpecification_EnableLowLatencyRateControl: @YES};
  OSStatus st = VTCompressionSessionCreate(NULL, w, h, kCMVideoCodecType_H264, (__bridge CFDictionaryRef)spec, NULL, NULL, h264Output, NULL, &gEncoder);
  if (st != noErr) {
    // Fall back to the normal rate controller.
    st = VTCompressionSessionCreate(NULL, w, h, kCMVideoCodecType_H264, NULL, NULL, NULL, h264Output, NULL, &gEncoder);
  }
  if (st != noErr) { emitEvent(@{@"event": @"error", @"message": [NSString stringWithFormat:@"H.264 encoder create failed (%d)", (int)st]}); gEncoder = NULL; return NO; }
  int bitrate = gBitrate > 0 ? gBitrate : (int)MIN(12000000, MAX(2500000, (double)w * h * 2.2));
  VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
  VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
  if (VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_ConstrainedHigh_AutoLevel) != noErr) {
    VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Main_AutoLevel);
  }
  VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFNumberRef)@(bitrate));
  VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFNumberRef)@(gMaxFPS));
  VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFNumberRef)@(gMaxFPS * 60));
  VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFNumberRef)@(60));
  VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_ColorPrimaries, kCVImageBufferColorPrimaries_ITU_R_709_2);
  VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_TransferFunction, kCVImageBufferTransferFunction_ITU_R_709_2);
  VTSessionSetProperty(gEncoder, kVTCompressionPropertyKey_YCbCrMatrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2);
  VTCompressionSessionPrepareToEncodeFrames(gEncoder);
  gH264Pool = makePool(w, h, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange);
  gEncW = w; gEncH = h;
  gForceKeyframe = YES;
  return YES;
}

static void ensureSourceBuffer(void) {
  if (gSourceBuffer || !gSurface) return;
  CVPixelBufferCreateWithIOSurface(NULL, gSurface, NULL, &gSourceBuffer);
}

// Copies (and scales) the live framebuffer into a pooled buffer we own, so the encoder
// never reads memory the simulator is writing.
static CVPixelBufferRef snapshotInto(CVPixelBufferPoolRef pool) {
  ensureSourceBuffer();
  if (!gSourceBuffer || !pool) return NULL;
  CVPixelBufferRef dst = NULL;
  if (CVPixelBufferPoolCreatePixelBuffer(NULL, pool, &dst) != kCVReturnSuccess) return NULL;
  CVBufferSetAttachment(dst, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(dst, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(dst, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  IOSurfaceLock(gSurface, kIOSurfaceLockReadOnly, NULL);
  OSStatus st = VTPixelTransferSessionTransferImage(gTransfer, gSourceBuffer, dst);
  IOSurfaceUnlock(gSurface, kIOSurfaceLockReadOnly, NULL);
  if (st != noErr) { CVPixelBufferRelease(dst); return NULL; }
  return dst;
}

static void encodeH264(void) {
  if (!ensureH264Encoder((int)IOSurfaceGetWidth(gSurface), (int)IOSurfaceGetHeight(gSurface))) return;
  CVPixelBufferRef buf = snapshotInto(gH264Pool);
  if (!buf) return;
  NSDictionary *props = gForceKeyframe ? @{(id)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES} : nil;
  gForceKeyframe = NO;
  CMTime pts = CMTimeMake((int64_t)nowUs(), 1000000);
  VTCompressionSessionEncodeFrame(gEncoder, buf, pts, kCMTimeInvalid, (__bridge CFDictionaryRef)props, NULL, NULL);
  CVPixelBufferRelease(buf);
}

static NSData *imageData(CIImage *image, NSString *format, double quality) {
  CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  NSData *d;
  if ([format isEqualToString:@"png"]) {
    d = [gCIContext PNGRepresentationOfImage:image format:kCIFormatBGRA8 colorSpace:cs options:@{}];
  } else {
    d = [gCIContext JPEGRepresentationOfImage:image colorSpace:cs options:@{(id)kCGImageDestinationLossyCompressionQuality: @(quality)}];
  }
  CGColorSpaceRelease(cs);
  return d;
}

static void encodeJPEG(void) {
  int w = evenDim(IOSurfaceGetWidth(gSurface) * gJPEGScale), h = evenDim(IOSurfaceGetHeight(gSurface) * gJPEGScale);
  if (!gJPEGPool || w != gJpegW || h != gJpegH) {
    if (gJPEGPool) CVPixelBufferPoolRelease(gJPEGPool);
    gJPEGPool = makePool(w, h, kCVPixelFormatType_32BGRA);
    gJpegW = w; gJpegH = h;
  }
  CVPixelBufferRef buf = snapshotInto(gJPEGPool);
  if (!buf) return;
  NSData *jpeg = imageData([CIImage imageWithCVPixelBuffer:buf], @"jpeg", gJPEGQuality);
  CVPixelBufferRelease(buf);
  if (!jpeg) return;
  NSMutableData *p = [NSMutableData dataWithCapacity:jpeg.length + 12];
  appendU64(p, nowUs());
  appendU16(p, (uint16_t)w);
  appendU16(p, (uint16_t)h);
  [p appendData:jpeg];
  emitPacket(0x04, p);
}

static void adoptSurface(IOSurfaceRef s) {
  if (gSurface && s && IOSurfaceGetID(gSurface) == IOSurfaceGetID(s)) return;
  if (gSourceBuffer) { CVPixelBufferRelease(gSourceBuffer); gSourceBuffer = NULL; }
  if (gSurface) CFRelease(gSurface);
  gSurface = s ? (IOSurfaceRef)CFRetain(s) : NULL;
  gLastSeed = 0;
  if (!gSurface) return;
  emitEvent(@{@"event": @"surface", @"width": @(IOSurfaceGetWidth(gSurface)), @"height": @(IOSurfaceGetHeight(gSurface))});
  gForceKeyframe = YES;
}

static BOOL refreshSurface(void) {
  if (!gScreenDescriptor) gScreenDescriptor = findMainScreenDescriptor();
  if (!gScreenDescriptor) return NO;
  IOSurfaceRef s = (__bridge IOSurfaceRef)MSG(gScreenDescriptor, @"framebufferSurface");
  if (!s) return NO;
  adoptSurface(s);
  return YES;
}

static void captureTick(void) {
  uint64_t now = nowUs();
  if (now - gLastSurfaceCheckUs > 1000000) {
    gLastSurfaceCheckUs = now;
    if (deviceState() != kSimDeviceStateBooted) {
      emitEvent(@{@"event": @"shutdown"});
      dispatch_sync(gOutQueue, ^{});
      exit(0);
    }
    refreshSurface();
  }
  if (!gSurface || (!gWantH264 && !gWantJPEG)) return;
  // Drop frames while the server is behind; the seed check re-encodes once it catches up.
  if (__atomic_load_n(&gPendingOutBytes, __ATOMIC_SEQ_CST) > 6 * 1024 * 1024) return;
  if (now - gLastEncodeUs < 1000000 / (uint64_t)MAX(1, gMaxFPS) - 1500) return;

  uint32_t seed = IOSurfaceGetSeed(gSurface);
  BOOL changed = seed != gLastSeed || gForceKeyframe;
  BOOL refine = NO;
  if (changed) {
    gLastSeed = seed;
    gLastChangeUs = now;
    gRefinesDone = 0;
  } else if (gWantH264 && gRefinesDone < 3) {
    // Re-encode a settled screen a few times: low-latency rate control can leave the last
    // frame of an animation blurry, and some decoders hold one frame until the next arrives.
    static const uint64_t delays[3] = {60000, 180000, 450000};
    if (now - gLastChangeUs >= delays[gRefinesDone]) { refine = YES; gRefinesDone++; }
  }
  if (!changed && !refine) return;
  gLastEncodeUs = now;
  if (gWantH264) encodeH264();
  if (gWantJPEG && changed) encodeJPEG();
  gForceKeyframe = NO; // encodeH264 consumes it; JPEG-only sessions must clear it too
}

static void handleScreenshot(NSDictionary *cmd) {
  id reqId = cmd[@"id"];
  if (!gSurface) refreshSurface();
  if (!gSurface) { emitDone(reqId, @"no framebuffer"); return; }
  double scale = [cmd[@"scale"] respondsToSelector:@selector(doubleValue)] ? [cmd[@"scale"] doubleValue] : 1.0;
  if (scale <= 0 || scale > 1) scale = 1.0;
  NSString *format = [cmd[@"format"] isEqual:@"jpeg"] ? @"jpeg" : @"png";
  double quality = cmd[@"quality"] ? [cmd[@"quality"] doubleValue] : 0.85;
  IOSurfaceLock(gSurface, kIOSurfaceLockReadOnly, NULL);
  CIImage *image = [CIImage imageWithIOSurface:gSurface];
  if (scale < 1.0) {
    CIFilter *f = [CIFilter filterWithName:@"CILanczosScaleTransform"];
    [f setValue:image forKey:kCIInputImageKey];
    [f setValue:@(scale) forKey:kCIInputScaleKey];
    [f setValue:@1.0 forKey:kCIInputAspectRatioKey];
    image = f.outputImage;
  }
  NSData *data = imageData(image, format, quality);
  IOSurfaceUnlock(gSurface, kIOSurfaceLockReadOnly, NULL);
  if (!data) { emitDone(reqId, @"encode failed"); return; }
  NSMutableData *p = [NSMutableData dataWithCapacity:data.length + 4];
  appendU32(p, (uint32_t)[reqId unsignedIntValue]);
  [p appendData:data];
  emitPacket(0x05, p);
}

#pragma mark - Input

static dispatch_queue_t gInputQueue;
static id gHID;
static SPDTUHIDClient *gDTUHID;
static NSString *gHIDError;
static uint64_t gLastMoveUs;

static BOOL ensureHID(void) {
  if (gHID) return YES;
  NSError *err = nil;
  Class cls = NSClassFromString(@"_TtC12SimulatorKit24SimDeviceLegacyHIDClient");
  gHID = ((id(*)(id, SEL, id, NSError **))objc_msgSend)([cls alloc], NSSelectorFromString(@"initWithDevice:error:"), gDevice, &err);
  if (!gHID) {
    gHIDError = [NSString stringWithFormat:@"HID client: %@", err.localizedDescription ?: @"unknown error"];
    return NO;
  }
  return YES;
}

// Sends one Indigo message and frees it. The client learns its mach port asynchronously
// after init, so "not connected" is retried for a few seconds before giving up.
static uint64_t gHIDDownUntilUs, gLastHIDErrorEventUs;

// Viewer input is fire-and-forget and has no request ID. Its failures must still
// reach viewers, including initialization and completion timeouts, not just the
// errors that make it through sendIndigo's retry loop.
static void reportInputError(NSString *message) {
  if (!message || nowUs() - gLastHIDErrorEventUs <= 5000000) return;
  gLastHIDErrorEventUs = nowUs();
  emitEvent(@{@"event": @"hid", @"status": @"error", @"message": message});
}

static BOOL sendDTUHID(xpc_object_t message, NSString **errorOut) {
  NSString *error = nil;
  if (!gDTUHID.healthy) {
    if (nowUs() < gHIDDownUntilUs) {
      error = gHIDError ?: @"The simulator input service is reconnecting";
    } else {
      // Reestablish the connection for new input, never replay previously sent events.
      gDTUHID = [SPDTUHIDClient connectToDevice:gDevice attempts:1 error:&error];
      if (!gDTUHID) { gHIDError = error; gHIDDownUntilUs = nowUs() + 5000000; }
    }
  }
  BOOL sent = !error && [gDTUHID sendMessage:message error:&error];
  if (errorOut) *errorOut = error;
  reportInputError(error);
  return sent;
}

static BOOL sendKeyboard(uint32_t usage, uint32_t operation, NSString **errorOut);

static BOOL sendIndigo(void *msg, NSString **errorOut) {
  if (!msg) return YES; // builder rate-limited a drag event; nothing to send
  if (!ensureHID()) {
    free(msg);
    if (errorOut) *errorOut = gHIDError;
    reportInputError(gHIDError);
    return NO;
  }
  if (nowUs() < gHIDDownUntilUs) {
    // The port just failed to connect: fail fast instead of stalling every queued input.
    free(msg);
    if (errorOut) *errorOut = gHIDError ?: @"simulator input is unavailable";
    return NO;
  }
  SEL sel = NSSelectorFromString(@"sendWithMessage:freeWhenDone:completionQueue:completion:");
  dispatch_queue_t replyQueue = dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0);
  NSString *lastError = nil;
  for (int attempt = 0; attempt < 80; attempt++) {
    __block NSError *sendError = nil;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    ((void(*)(id, SEL, void *, BOOL, id, id))objc_msgSend)(gHID, sel, msg, NO, replyQueue, ^(NSError *e) {
      sendError = e;
      dispatch_semaphore_signal(sem);
    });
    if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) != 0) {
      // Still in flight: leak the message rather than free memory the client may read.
      // Do not queue another three-second wait for every pending pointer move.
      // A later input gets a fresh client after a short cooldown.
      gHID = nil;
      gHIDError = @"The simulator's input service timed out. Try again in a few seconds.";
      gHIDDownUntilUs = nowUs() + 5000000;
      if (errorOut) *errorOut = gHIDError;
      reportInputError(gHIDError);
      return NO;
    }
    if (!sendError) { free(msg); return YES; }
    lastError = sendError.description;
    if ([lastError containsString:@"NotConnected"]) { usleep(50000); continue; }
    if ([lastError containsString:@"machPortInvalid"]) {
      // backboardd restarted inside the simulator; rebuild the client once.
      gHID = nil;
      if (!ensureHID()) break;
      usleep(100000);
      continue;
    }
    break;
  }
  free(msg);
  if ([lastError containsString:@"NotConnected"]) {
    lastError = @"The simulator's HID port never connected. Reboot the simulator, or open it once in Simulator.app.";
    gHIDError = lastError;
    gHIDDownUntilUs = nowUs() + 5000000;
  }
  if (errorOut) *errorOut = lastError;
  reportInputError(lastError);
  return NO;
}

static CGPoint clampPoint(double x, double y) {
  return CGPointMake(MIN(1.0, MAX(0.0, x)), MIN(1.0, MAX(0.0, y)));
}

static void *touchMessage(uint64_t type, CGPoint p, CGPoint *p2) {
  CGPoint a = p;
  CGPoint b = p2 ? *p2 : CGPointZero;
  return gIndigoMouse(&a, p2 ? &b : NULL, kTargetDigitizer, type, CGSizeMake(1.0, 1.0), 0);
}

// Moves arriving faster than SimulatorKit's ~16ms drag limit are coalesced to the latest.
static const uint64_t kMoveIntervalUs = 16000;
static dispatch_block_t gPendingFlush;
static CGPoint gPendingMove, gPendingMove2;
static BOOL gPendingHas2;

static BOOL sendMove(CGPoint p, CGPoint *p2, NSString **err) {
  if (SPUsesDTUHID()) {
    if (nowUs() - gLastMoveUs < kMoveIntervalUs) return NO;
    gLastMoveUs = nowUs();
    sendDTUHID(SPDTUTouchMessage(1, p, p2), err);
    return YES; // failures are reported, only rate limiting requests rescheduling
  }
  void *m = touchMessage(kEventDragged, p, p2);
  if (!m) return NO;
  gLastMoveUs = nowUs();
  sendIndigo(m, err);
  return YES;
}

// Every caller and the one-shot block run on gInputQueue. A cancelled block
// cannot run concurrently with release or consume the next gesture's move.
static void cancelPendingMove(void) {
  if (gPendingFlush) dispatch_block_cancel(gPendingFlush);
  gPendingFlush = nil;
}

static void scheduleMove(void) {
  if (gPendingFlush) return;
  uint64_t now = nowUs(), deadline = gLastMoveUs + kMoveIntervalUs;
  // Legacy Indigo may still refuse a drag just beyond the estimated deadline.
  uint64_t delay = deadline > now ? deadline - now : 1000;
  gPendingFlush = dispatch_block_create(0, ^{
    gPendingFlush = nil;
    CGPoint p2 = gPendingMove2;
    if (!sendMove(gPendingMove, gPendingHas2 ? &p2 : NULL, NULL)) scheduleMove();
  });
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay * NSEC_PER_USEC), gInputQueue, gPendingFlush);
}

// iOS ignores touches shorter than a real finger can make; clicks from automation and fast
// mice can release within a millisecond, so every touch is held at least this long.
static const uint64_t kMinTouchUs = 45000;
static uint64_t gTouchBeganUs;

static NSString *touch(NSString *phase, CGPoint p, CGPoint *p2) {
  NSString *err = nil;
  if ([phase isEqualToString:@"began"]) {
    cancelPendingMove();
    gTouchBeganUs = nowUs();
    if (SPUsesDTUHID()) sendDTUHID(SPDTUTouchMessage(0, p, p2), &err);
    else sendIndigo(touchMessage(kEventDown, p, p2), &err);
  } else if ([phase isEqualToString:@"moved"]) {
    if (!sendMove(p, p2, &err)) {
      gPendingMove = p;
      gPendingHas2 = p2 != NULL;
      if (p2) gPendingMove2 = *p2;
      scheduleMove();
    } else {
      cancelPendingMove();
    }
  } else { // ended / cancelled
    cancelPendingMove();
    uint64_t held = nowUs() - gTouchBeganUs;
    if (held < kMinTouchUs) usleep((useconds_t)(kMinTouchUs - held));
    if (SPUsesDTUHID()) sendDTUHID(SPDTUTouchMessage(2, p, p2), &err);
    else sendIndigo(touchMessage(kEventUp, p, p2), &err);
  }
  return err;
}

static void sleepMs(double ms) { if (ms > 0) usleep((useconds_t)(ms * 1000)); }

static NSString *swipe(CGPoint from, CGPoint to, double duration) {
  NSString *err = touch(@"began", from, NULL);
  if (err) return err;
  int steps = MAX(2, (int)(duration / 0.017));
  for (int i = 1; i <= steps; i++) {
    double t = (double)i / steps;
    CGPoint p = CGPointMake(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
    sleepMs(duration * 1000.0 / steps);
    while (!sendMove(p, NULL, &err)) sleepMs(4);
    if (err) {
      touch(@"ended", p, NULL);
      return err;
    }
  }
  sleepMs(20);
  return touch(@"ended", to, NULL);
}

static uint32_t buttonCode(NSString *name) {
  static NSDictionary *codes;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    codes = @{@"home": @0x0, @"lock": @0x1, @"power": @0x1, @"side": @0xbb8,
              @"siri": @0x400002, @"applepay": @0x1f4};
  });
  NSNumber *n = codes[name.lowercaseString];
  return n ? n.unsignedIntValue : UINT32_MAX;
}

static NSString *button(NSString *name, NSString *phase, double duration) {
  uint32_t code = buttonCode(name);
  if (code == UINT32_MAX) return [NSString stringWithFormat:@"unknown button '%@'", name];
  if (SPUsesDTUHID()) {
    if ([name.lowercaseString isEqualToString:@"applepay"]) {
      // Apple Pay has no single consumer usage. It is two side-button presses.
      if (![phase isEqualToString:@"press"]) return @"Apple Pay supports only a complete press";
      NSString *error = button(@"side", @"press", duration);
      if (error) return error;
      sleepMs(100);
      return button(@"side", @"press", duration);
    }
    uint64_t usage = code == 0 ? 0x40 : code == 0x400002 ? 0xcf : 0x30;
    NSString *error = nil;
    if (![phase isEqualToString:@"up"]) sendDTUHID(SPDTUButtonMessage(usage, YES), &error);
    if (error || [phase isEqualToString:@"down"]) return error;
    if (![phase isEqualToString:@"up"]) sleepMs(duration > 0 ? duration * 1000 : 80);
    sendDTUHID(SPDTUButtonMessage(usage, NO), &error);
    return error;
  }
  NSString *err = nil;
  if (![phase isEqualToString:@"up"]) sendIndigo(gIndigoButton(code, kOpDown, kTargetHardware), &err);
  if (err) return err;
  if ([phase isEqualToString:@"down"]) return nil;
  if (![phase isEqualToString:@"up"]) sleepMs(duration > 0 ? duration * 1000 : 80);
  sendIndigo(gIndigoButton(code, kOpUp, kTargetHardware), &err);
  return err;
}

static BOOL sendKeyboard(uint32_t usage, uint32_t operation, NSString **errorOut) {
  if (SPUsesDTUHID()) return sendDTUHID(SPDTUKeyMessage(usage, operation == kOpDown, NO), errorOut);
  return sendIndigo(gIndigoKeyboard(usage, operation), errorOut);
}

static NSString *key(uint32_t usage, NSString *phase) {
  NSString *err = nil;
  if (![phase isEqualToString:@"up"]) sendKeyboard(usage, kOpDown, &err);
  if (err || [phase isEqualToString:@"down"]) return err;
  if (![phase isEqualToString:@"up"]) sleepMs(8);
  sendKeyboard(usage, kOpUp, &err);
  return err;
}

// US keyboard layout: character -> (HID usage, needs shift).
static BOOL usageForChar(unichar c, uint32_t *usage, BOOL *shift) {
  *shift = NO;
  if (c >= 'a' && c <= 'z') { *usage = 0x04 + (c - 'a'); return YES; }
  if (c >= 'A' && c <= 'Z') { *usage = 0x04 + (c - 'A'); *shift = YES; return YES; }
  if (c >= '1' && c <= '9') { *usage = 0x1E + (c - '1'); return YES; }
  if (c == '0') { *usage = 0x27; return YES; }
  static const char *plain = " -=[]\\;'`,./\n\t";
  static const uint32_t plainUsage[] = {0x2C, 0x2D, 0x2E, 0x2F, 0x30, 0x31, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x28, 0x2B};
  static const char *shifted = "!@#$%^&*()_+{}|:\"~<>?";
  static const uint32_t shiftedUsage[] = {0x1E, 0x1F, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x2D, 0x2E, 0x2F, 0x30, 0x31, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38};
  if (c == '\r') { *usage = 0x28; return YES; }
  for (int i = 0; plain[i]; i++) if (plain[i] == c) { *usage = plainUsage[i]; return YES; }
  for (int i = 0; shifted[i]; i++) if (shifted[i] == c) { *usage = shiftedUsage[i]; *shift = YES; return YES; }
  return NO;
}

static NSString *typeASCII(NSString *text) {
  NSString *err = nil;
  for (NSUInteger i = 0; i < text.length && !err; i++) {
    uint32_t usage; BOOL shift;
    if (!usageForChar([text characterAtIndex:i], &usage, &shift)) {
      return [NSString stringWithFormat:@"cannot type character U+%04X on a US keyboard", [text characterAtIndex:i]];
    }
    if (shift) sendKeyboard(0xE1, kOpDown, &err);
    if (!err) sendKeyboard(usage, kOpDown, &err);
    if (!err) sendKeyboard(usage, kOpUp, &err);
    if (shift) sendKeyboard(0xE1, kOpUp, NULL);
    sleepMs(12);
  }
  return err;
}

static double num(NSDictionary *d, NSString *k, double fallback) {
  id v = d[k];
  return [v respondsToSelector:@selector(doubleValue)] ? [v doubleValue] : fallback;
}

static void handleInput(NSDictionary *cmd) {
  NSString *name = cmd[@"cmd"];
  id reqId = cmd[@"id"];
  NSString *err = nil;
  if ([name isEqualToString:@"touch"]) {
    CGPoint p = clampPoint(num(cmd, @"x", 0), num(cmd, @"y", 0));
    if (cmd[@"x2"]) {
      CGPoint p2 = clampPoint(num(cmd, @"x2", 0), num(cmd, @"y2", 0));
      err = touch(cmd[@"phase"] ?: @"began", p, &p2);
    } else {
      err = touch(cmd[@"phase"] ?: @"began", p, NULL);
    }
  } else if ([name isEqualToString:@"tap"]) {
    CGPoint p = clampPoint(num(cmd, @"x", 0), num(cmd, @"y", 0));
    err = touch(@"began", p, NULL);
    if (!err) { sleepMs(num(cmd, @"duration", 0.06) * 1000); err = touch(@"ended", p, NULL); }
  } else if ([name isEqualToString:@"swipe"]) {
    err = swipe(clampPoint(num(cmd, @"x1", 0), num(cmd, @"y1", 0)), clampPoint(num(cmd, @"x2", 0), num(cmd, @"y2", 0)), MAX(0.05, num(cmd, @"duration", 0.3)));
  } else if ([name isEqualToString:@"button"]) {
    err = button(cmd[@"button"] ?: @"home", cmd[@"phase"] ?: @"press", num(cmd, @"duration", 0));
  } else if ([name isEqualToString:@"key"]) {
    NSArray *mods = [cmd[@"modifiers"] isKindOfClass:NSArray.class] ? cmd[@"modifiers"] : @[];
    NSString *phase = cmd[@"phase"] ?: @"press";
    for (NSNumber *m in mods) if (!err) sendKeyboard(m.unsignedIntValue, kOpDown, &err);
    if (!err) err = key((uint32_t)num(cmd, @"usage", 0), phase);
    for (NSNumber *m in mods.reverseObjectEnumerator) sendKeyboard(m.unsignedIntValue, kOpUp, &err);
  } else if ([name isEqualToString:@"text"]) {
    err = typeASCII([cmd[@"text"] isKindOfClass:NSString.class] ? cmd[@"text"] : @"");
  } else {
    err = [NSString stringWithFormat:@"unknown command '%@'", name];
  }
  reportInputError(err);
  emitDone(reqId, err);
}

#pragma mark - Commands

static void handleCommand(NSDictionary *cmd) {
  NSString *name = cmd[@"cmd"];
  if (![name isKindOfClass:NSString.class]) return;
  if ([name isEqualToString:@"stream"]) {
    dispatch_async(gCaptureQueue, ^{
      BOOL oldH264 = gWantH264;
      double oldScale = gH264Scale;
      int oldBitrate = gBitrate;
      gWantH264 = [cmd[@"h264"] boolValue];
      gWantJPEG = [cmd[@"jpeg"] boolValue];
      gH264Scale = MIN(1.0, MAX(0.2, num(cmd, @"scale", gH264Scale)));
      gJPEGScale = MIN(1.0, MAX(0.2, num(cmd, @"jpegScale", gJPEGScale)));
      gJPEGQuality = MIN(0.95, MAX(0.3, num(cmd, @"jpegQuality", gJPEGQuality)));
      gMaxFPS = (int)MIN(60, MAX(5, num(cmd, @"fps", gMaxFPS)));
      gBitrate = (int)num(cmd, @"bitrate", gBitrate);
      if (gH264Scale != oldScale || gBitrate != oldBitrate || !gWantH264) {
        if (gEncoder) { VTCompressionSessionCompleteFrames(gEncoder, kCMTimeInvalid); VTCompressionSessionInvalidate(gEncoder); CFRelease(gEncoder); gEncoder = NULL; }
        resetLastFormat();
        gEncW = gEncH = 0;
      }
      if (gWantH264 && !oldH264) gForceKeyframe = YES;
      gLastSeed = 0; // repaint for the new configuration
      emitDone(cmd[@"id"], nil);
    });
  } else if ([name isEqualToString:@"keyframe"]) {
    dispatch_async(gCaptureQueue, ^{
      gForceKeyframe = YES;
      resetLastFormat(); // resend the decoder config along with the keyframe
    });
  } else if ([name isEqualToString:@"screenshot"]) {
    dispatch_async(gCaptureQueue, ^{ handleScreenshot(cmd); });
  } else if ([name isEqualToString:@"ping"]) {
    emitEvent(@{@"event": @"pong", @"id": cmd[@"id"] ?: [NSNull null]});
  } else if ([name isEqualToString:@"quit"]) {
    dispatch_sync(gOutQueue, ^{});
    exit(0);
  } else {
    dispatch_async(gInputQueue, ^{ handleInput(cmd); });
  }
}

static void readStdin(void) {
  [NSThread detachNewThreadWithBlock:^{
    char *line = NULL;
    size_t cap = 0;
    ssize_t n;
    while ((n = getline(&line, &cap, stdin)) > 0) {
      @autoreleasepool {
        NSData *data = [NSData dataWithBytes:line length:(NSUInteger)n];
        id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if ([obj isKindOfClass:NSDictionary.class]) handleCommand(obj);
      }
    }
    // Server closed our stdin: finish pending output and exit.
    dispatch_sync(gOutQueue, ^{});
    exit(0);
  }];
}

#pragma mark - Main

// The private API shapes this helper was written against (Xcode 26.2). If Apple changes one,
// doctor says which, so a new Xcode can be checked before anything is sent to a simulator.
static NSString *const kExpectedPrototypes[] = {
  @"IndigoHIDMessage *IndigoHIDMessageForMouseNSEvent(CGPoint *, CGPoint *, IndigoHIDTarget, NSEventType, NSSize, IndigoHIDEdge)",
  @"IndigoHIDMessage *IndigoHIDMessageForButton(IndigoHIDButtonKeyCode, IndigoHIDButtonOp, IndigoHIDTarget)",
  @"IndigoHIDMessage *IndigoHIDMessageForKeyboardArbitrary(uint32_t, IndigoHIDButtonOp)",
};

static NSString *plistValue(NSString *path, NSString *key) {
  return [NSDictionary dictionaryWithContentsOfFile:path][key];
}

static int doctor(void) {
  NSMutableArray *checks = [NSMutableArray array];
  __block BOOL allOK = YES;
  void (^check)(NSString *, BOOL, NSString *) = ^(NSString *name, BOOL ok, NSString *detail) {
    if (!ok) allOK = NO;
    [checks addObject:@{@"name": name, @"ok": @(ok), @"detail": detail ?: @""}];
  };
  NSString *dev = developerDir();
  NSString *xcodeVersion = plistValue([dev stringByAppendingPathComponent:@"../version.plist"], @"CFBundleShortVersionString");
  NSString *xcodeBuild = plistValue([dev stringByAppendingPathComponent:@"../version.plist"], @"ProductBuildVersion");
  NSString *coreSimVersion = plistValue(@"/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Resources/Info.plist", @"CFBundleVersion");
  NSString *err = loadFrameworks();
  check(@"frameworks", err == nil, err ?: @"CoreSimulator and SimulatorKit load");

  if (!err && !SPUsesDTUHID()) {
    NSData *bin = [NSData dataWithContentsOfFile:gSimulatorKitPath options:NSDataReadingMappedIfSafe error:nil];
    for (NSUInteger i = 0; i < sizeof(kExpectedPrototypes) / sizeof(kExpectedPrototypes[0]); i++) {
      NSString *expected = kExpectedPrototypes[i];
      NSString *fn = [[expected componentsSeparatedByString:@"("][0] componentsSeparatedByString:@"*"].lastObject;
      BOOL same = bin && [bin rangeOfData:[expected dataUsingEncoding:NSUTF8StringEncoding] options:0 range:NSMakeRange(0, bin.length)].location != NSNotFound;
      NSString *detail = same ? @"unchanged" : @"signature changed or not found; input may misbehave";
      if (!same && bin) {
        NSRange r = [bin rangeOfData:[[fn stringByAppendingString:@"("] dataUsingEncoding:NSUTF8StringEncoding] options:0 range:NSMakeRange(0, bin.length)];
        if (r.location != NSNotFound) {
          NSUInteger endAt = MIN(bin.length, r.location + 200);
          NSString *tail = [[NSString alloc] initWithData:[bin subdataWithRange:NSMakeRange(r.location, endAt - r.location)] encoding:NSASCIIStringEncoding];
          NSRange close = [tail rangeOfString:@")"];
          if (close.location != NSNotFound) detail = [NSString stringWithFormat:@"changed: %@", [tail substringToIndex:close.location + 1]];
        }
      }
      check([NSString stringWithFormat:@"api %@", fn], same, detail);
    }

    // Build (never send) a touch message and confirm the layout the helper relies on.
    CGPoint p = CGPointMake(0.25, 0.75);
    uint8_t *m = gIndigoMouse(&p, NULL, kTargetDigitizer, kEventDown, CGSizeMake(1, 1), 0);
    BOOL layoutOK = m && *(uint32_t *)(m + 0x18) == 0xa0 && m[0x1c] == 2;
    if (layoutOK) {
      double x, y;
      memcpy(&x, m + 0x3c, sizeof x);
      memcpy(&y, m + 0x44, sizeof y);
      layoutOK = fabs(x - 0.25) < 1e-9 && fabs(y - 0.75) < 1e-9;
    }
    free(m);
    check(@"api touch message layout", layoutOK, layoutOK ? @"unchanged" : @"IndigoHID touch message layout changed");

    Class hid = NSClassFromString(@"_TtC12SimulatorKit24SimDeviceLegacyHIDClient");
    BOOL hidOK = [hid instancesRespondToSelector:NSSelectorFromString(@"initWithDevice:error:")] &&
                 [hid instancesRespondToSelector:NSSelectorFromString(@"sendWithMessage:freeWhenDone:completionQueue:completion:")];
    check(@"api HID client", hidOK, hidOK ? @"unchanged" : @"SimDeviceLegacyHIDClient methods changed");

  }
  if (!err) {
    if (SPUsesDTUHID()) check(@"api DTUHID", YES, @"simulator XPC functions and service lookup signature verified");
    Protocol *surface = objc_getProtocol("SimDisplayIOSurfaceRenderable");
    Protocol *display = objc_getProtocol("SimDisplayDescriptorState");
    BOOL fbOK = surface && display &&
                protocol_getMethodDescription(surface, NSSelectorFromString(@"framebufferSurface"), YES, YES).name &&
                protocol_getMethodDescription(display, NSSelectorFromString(@"displayClass"), YES, YES).name &&
                [NSClassFromString(@"SimServiceContext") respondsToSelector:NSSelectorFromString(@"sharedServiceContextForDeveloperDir:error:")];
    check(@"api framebuffer", fbOK, fbOK ? @"unchanged" : @"display protocols changed; video may not work");
  }

  NSDictionary *r = @{
    @"ok": @(allOK),
    @"developerDir": dev,
    @"xcode": [NSString stringWithFormat:@"%@ (%@)", xcodeVersion ?: @"?", xcodeBuild ?: @"?"],
    @"coreSimulator": coreSimVersion ?: @"?",
    @"inputTransport": SPUsesDTUHID() ? @"dtuhid" : @"indigo",
    @"verifiedAgainst": @"Xcode 26.2 (17C52) / iOS 26.2; Xcode 27.2 beta (27B5019j) / iOS 26.2 and 27.0 (24A434); see docs/how-it-works.md for host caveat",
    @"checks": checks,
    @"frameworks": err ?: @"ok",
  };
  printf("%s\n", [[[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:r options:0 error:nil] encoding:NSUTF8StringEncoding] UTF8String]);
  return allOK ? 0 : 1;
}

// Read-only health check for one device: framebuffer, HID port, state. Registers nothing.
static int status(NSString *udid) {
  NSMutableDictionary *r = [NSMutableDictionary dictionary];
  NSString *err = loadFrameworks();
  if (!err) gDevice = findDevice(udid, &err);
  if (!err) {
    r[@"state"] = @(deviceState());
    if (deviceState() == kSimDeviceStateBooted) {
      id desc = findMainScreenDescriptor();
      IOSurfaceRef s = desc ? (__bridge IOSurfaceRef)MSG(desc, @"framebufferSurface") : NULL;
      r[@"framebuffer"] = s ? @{@"width": @(IOSurfaceGetWidth(s)), @"height": @(IOSurfaceGetHeight(s)), @"seed": @(IOSurfaceGetSeed(s))} : [NSNull null];
      BOOL hidPort = NO;
      for (id port in MSG(MSG(gDevice, @"io"), @"ioPorts")) {
        id d = MSG(port, @"descriptor");
        if ([d respondsToSelector:NSSelectorFromString(@"legacyHIDEventPort")]) hidPort = MSG(d, @"legacyHIDEventPort") != nil;
      }
      r[@"hidPort"] = @(hidPort);
    }
  }
  r[@"ok"] = @(err == nil);
  if (err) r[@"error"] = err;
  printf("%s\n", [[[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:r options:0 error:nil] encoding:NSUTF8StringEncoding] UTF8String]);
  return err ? 1 : 0;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    if (argc >= 2 && strcmp(argv[1], "doctor") == 0) return doctor();
    if (argc >= 3 && strcmp(argv[1], "status") == 0) return status(@(argv[2]));
    if (argc < 3 || strcmp(argv[1], "session") != 0) {
      fprintf(stderr, "usage: simbridge session <udid>\n       simbridge status <udid>\n       simbridge doctor\n");
      return 2;
    }
    gUDID = @(argv[2]);
    gOutQueue = dispatch_queue_create("simbridge.out", DISPATCH_QUEUE_SERIAL);
    gCaptureQueue = dispatch_queue_create("simbridge.capture", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
    gInputQueue = dispatch_queue_create("simbridge.input", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));

    NSString *err = loadFrameworks();
    if (!err) gDevice = findDevice(gUDID, &err);
    if (!err && deviceState() != kSimDeviceStateBooted) err = @"simulator is not booted";
    // Video cannot make the viewer ready while input is still a black hole.
    if (!err && SPUsesDTUHID()) gDTUHID = [SPDTUHIDClient connectToDevice:gDevice attempts:5 error:&err];
    if (err) {
      emitEvent(@{@"event": @"fatal", @"message": err});
      dispatch_sync(gOutQueue, ^{});
      return 1;
    }
    gCIContext = [CIContext contextWithOptions:@{kCIContextUseSoftwareRenderer: @NO}];
    VTPixelTransferSessionCreate(NULL, &gTransfer);
    VTSessionSetProperty(gTransfer, kVTPixelTransferPropertyKey_ScalingMode, kVTScalingMode_Normal);

    __block BOOL haveSurface = NO;
    dispatch_sync(gCaptureQueue, ^{ haveSurface = refreshSurface(); });
    if (!haveSurface) {
      emitEvent(@{@"event": @"fatal", @"message": @"could not find the simulator's main display framebuffer"});
      dispatch_sync(gOutQueue, ^{});
      return 1;
    }
    emitEvent(@{@"event": @"ready", @"udid": gUDID, @"name": MSG(gDevice, @"name") ?: @"",
                @"width": @(IOSurfaceGetWidth(gSurface)), @"height": @(IOSurfaceGetHeight(gSurface))});

    dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, gCaptureQueue);
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, NSEC_PER_SEC / 120, NSEC_PER_MSEC);
    dispatch_source_set_event_handler(timer, ^{ @autoreleasepool { captureTick(); } });
    dispatch_resume(timer);

    readStdin();
    CFRunLoopRun();
  }
  return 0;
}
