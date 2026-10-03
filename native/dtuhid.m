#import "dtuhid.h"
#import <dlfcn.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <unistd.h>

// DTUHID's typed XPC contract and 1155.4 transition were verified against
// https://github.com/facebook/idb/tree/main/FBSimulatorControl/HID
// and FBSimulatorControl/XPC/SimulatorXPCConnection.swift. No CoreSimulator
// callbacks are registered. A service lookup alone does not prove input works.
static const char *const kService = "com.apple.coredevice.feature.remote.hid.digitizer";
typedef void *(*EndpointFromPort)(mach_port_t, uint64_t, uint64_t);
typedef void *(*ConnectionFromEndpoint)(xpc_object_t);
typedef void (*EnableSim2Host)(xpc_connection_t);

BOOL SPUsesDTUHID(void) {
  static BOOL modern;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    Class device = NSClassFromString(@"SimDevice");
    NSString *version = device ? [NSBundle bundleForClass:device].infoDictionary[@"CFBundleVersion"] : nil;
    modern = version && [version compare:@"1155.4" options:NSNumericSearch] != NSOrderedAscending;
  });
  return modern;
}

NSString *SPDTUHIDCompatibilityError(void) {
  if (!dlsym(RTLD_DEFAULT, "xpc_endpoint_create_mach_port_4sim") ||
      !dlsym(RTLD_DEFAULT, "xpc_connection_create_from_endpoint") ||
      !dlsym(RTLD_DEFAULT, "xpc_connection_enable_sim2host_4sim")) {
    return @"DTUHID simulator XPC functions are unavailable";
  }
  Method lookup = class_getInstanceMethod(NSClassFromString(@"SimDevice"), NSSelectorFromString(@"lookup:error:"));
  // Inspected on CoreSimulator 1171.7: mach_port_t (id, SEL, NSString *, NSError **).
  const char *encoding = lookup ? method_getTypeEncoding(lookup) : NULL;
  if (!encoding || strcmp(encoding, "I32@0:8@16^@24") != 0) return @"SimDevice service lookup signature changed";
  return nil;
}

static xpc_object_t envelope(const char *type, xpc_object_t payload, BOOL barrier) {
  xpc_object_t message = xpc_dictionary_create(NULL, NULL, 0);
  xpc_dictionary_set_string(message, "messageType", type);
  xpc_dictionary_set_string(message, "featureIdentifier", kService);
  xpc_dictionary_set_bool(message, "isBarrier", barrier);
  xpc_dictionary_set_value(message, "payload", payload);
  return message;
}

static xpc_object_t pointPayload(CGPoint point) {
  xpc_object_t payload = xpc_dictionary_create(NULL, NULL, 0);
  xpc_dictionary_set_double(payload, "x", point.x);
  xpc_dictionary_set_double(payload, "y", point.y);
  return payload;
}

xpc_object_t SPDTUTouchMessage(uint64_t phase, CGPoint point, const CGPoint *secondPoint) {
  xpc_object_t payload = xpc_dictionary_create(NULL, NULL, 0);
  xpc_dictionary_set_value(payload, "pointOne", pointPayload(point));
  if (secondPoint) xpc_dictionary_set_value(payload, "pointTwo", pointPayload(*secondPoint));
  xpc_dictionary_set_uint64(payload, "eventType", phase); // start 0, position 1, end 2
  xpc_dictionary_set_uint64(payload, "edge", 0);
  xpc_dictionary_set_uint64(payload, "target", 0); // main display
  return envelope("IndigoDigitizerEvent", payload, NO);
}

xpc_object_t SPDTUButtonMessage(uint64_t usage, BOOL down) {
  xpc_object_t payload = xpc_dictionary_create(NULL, NULL, 0);
  xpc_dictionary_set_uint64(payload, "usagePage", 0x0c);
  xpc_dictionary_set_uint64(payload, "usageCode", usage);
  xpc_dictionary_set_uint64(payload, "state", down ? 1 : 2);
  return envelope("IndigoButtonEvent", payload, NO);
}

xpc_object_t SPDTUKeyMessage(uint64_t usage, BOOL down, BOOL barrier) {
  xpc_object_t payload = xpc_dictionary_create(NULL, NULL, 0);
  xpc_dictionary_set_uint64(payload, "usageCode", usage);
  xpc_dictionary_set_uint64(payload, "state", down ? 1 : 2);
  return envelope("IndigoKeyboardButtonEvent", payload, barrier);
}

@interface SPDTUHIDClient ()
@property (nonatomic, strong) xpc_connection_t connection;
@property (nonatomic, strong) dispatch_queue_t replyQueue;
@property (nonatomic, copy) NSString *connectionError;
@end

@implementation SPDTUHIDClient

- (BOOL)healthy {
  @synchronized (self) { return self.connection && !self.connectionError; }
}

- (void)dealloc {
  if (_connection) xpc_connection_cancel(_connection);
}

+ (instancetype)connectToDevice:(id)device attempts:(NSUInteger)attempts error:(NSString **)error {
  NSString *failure = SPDTUHIDCompatibilityError();
  if (failure) { if (error) *error = failure; return nil; }
  for (NSUInteger attempt = 0; attempt < attempts; attempt++) {
    SPDTUHIDClient *client = [self new];
    if ([client openDevice:device error:&failure]) return client;
    if (attempt + 1 < attempts) usleep(4000000); // allow guest launchd's cold-start throttle to settle
  }
  if (error) *error = failure ?: @"The simulator input service did not respond";
  return nil;
}

- (BOOL)openDevice:(id)device error:(NSString **)error {
  NSError *lookupError = nil;
  mach_port_t port = ((mach_port_t(*)(id, SEL, id, NSError **))objc_msgSend)(
      device, NSSelectorFromString(@"lookup:error:"), @(kService), &lookupError);
  if (port == MACH_PORT_NULL) {
    *error = [NSString stringWithFormat:@"Simulator input service lookup failed: %@", lookupError.localizedDescription ?: @"no port"];
    return NO;
  }
  EndpointFromPort makeEndpoint = (EndpointFromPort)dlsym(RTLD_DEFAULT, "xpc_endpoint_create_mach_port_4sim");
  ConnectionFromEndpoint makeConnection = (ConnectionFromEndpoint)dlsym(RTLD_DEFAULT, "xpc_connection_create_from_endpoint");
  EnableSim2Host enable = (EnableSim2Host)dlsym(RTLD_DEFAULT, "xpc_connection_enable_sim2host_4sim");
  // These Create functions return retained objects; the endpoint consumes the port's send right.
  xpc_object_t endpoint = (__bridge_transfer xpc_object_t)makeEndpoint(port, 0, 0);
  self.connection = endpoint ? (__bridge_transfer xpc_connection_t)makeConnection(endpoint) : nil;
  if (!self.connection) { *error = @"Could not open the simulator input connection"; return NO; }
  enable(self.connection); // Without this flag a peer can connect while all payloads are dropped.
  self.replyQueue = dispatch_queue_create("simbridge.dtuhid", DISPATCH_QUEUE_SERIAL);
  xpc_connection_set_target_queue(self.connection, self.replyQueue);
  __weak SPDTUHIDClient *weakSelf = self;
  xpc_connection_set_event_handler(self.connection, ^(xpc_object_t event) {
    if (xpc_get_type(event) != XPC_TYPE_ERROR) return;
    SPDTUHIDClient *client = weakSelf;
    if (!client) return;
    @synchronized (client) { client.connectionError = @"The simulator input connection was interrupted. Try again."; }
  });
  xpc_connection_resume(self.connection);

  // A harmless key-up barrier proves the guest daemon is alive, unlike one-way sends.
  dispatch_semaphore_t answered = dispatch_semaphore_create(0);
  __block BOOL alive = NO;
  xpc_connection_send_message_with_reply(self.connection, SPDTUKeyMessage(0, NO, YES), self.replyQueue, ^(xpc_object_t reply) {
    alive = xpc_get_type(reply) != XPC_TYPE_ERROR;
    dispatch_semaphore_signal(answered);
  });
  if (dispatch_semaphore_wait(answered, dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC)) || !alive) {
    *error = @"The simulator input service did not answer its readiness check";
    xpc_connection_cancel(self.connection);
    return NO;
  }
  usleep(200000); // The reply precedes completion of the guest's device-open work.
  if (!self.healthy) { *error = self.connectionError; return NO; }
  return YES;
}

- (BOOL)sendMessage:(xpc_object_t)message error:(NSString **)error {
  @synchronized (self) {
    if (!self.connection || self.connectionError) {
      if (error) *error = self.connectionError ?: @"The simulator input service is disconnected";
      return NO;
    }
    // XPC preserves ordering on this connection. No round trip per pointer move.
    xpc_connection_send_message(self.connection, message);
  }
  return YES;
}
@end
