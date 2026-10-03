#import "../native/dtuhid.h"
#import <assert.h>

static xpc_object_t payload(xpc_object_t message, const char *type) {
  assert(strcmp(xpc_dictionary_get_string(message, "messageType"), type) == 0);
  assert(strcmp(xpc_dictionary_get_string(message, "featureIdentifier"), "com.apple.coredevice.feature.remote.hid.digitizer") == 0);
  assert(xpc_get_type(xpc_dictionary_get_value(message, "isBarrier")) == XPC_TYPE_BOOL);
  return xpc_dictionary_get_value(message, "payload");
}

static void unsignedValue(xpc_object_t object, const char *key, uint64_t expected) {
  assert(xpc_get_type(xpc_dictionary_get_value(object, key)) == XPC_TYPE_UINT64);
  assert(xpc_dictionary_get_uint64(object, key) == expected);
}

int main(void) {
  @autoreleasepool {
    // DTUHID rejects signed integers, strings, and null instead of an omitted point.
    for (uint64_t phase = 0; phase <= 2; phase++) {
      xpc_object_t touch = payload(SPDTUTouchMessage(phase, CGPointMake(.25, .75), NULL), "IndigoDigitizerEvent");
      assert(xpc_dictionary_get_value(touch, "pointTwo") == NULL);
      unsignedValue(touch, "eventType", phase);
      unsignedValue(touch, "edge", 0);
      unsignedValue(touch, "target", 0);
      xpc_object_t point = xpc_dictionary_get_value(touch, "pointOne");
      assert(xpc_get_type(xpc_dictionary_get_value(point, "x")) == XPC_TYPE_DOUBLE);
      assert(xpc_dictionary_get_double(point, "x") == .25);
      assert(xpc_dictionary_get_double(point, "y") == .75);
    }
    CGPoint second = CGPointMake(.8, .9);
    xpc_object_t two = payload(SPDTUTouchMessage(1, CGPointZero, &second), "IndigoDigitizerEvent");
    assert(xpc_dictionary_get_double(xpc_dictionary_get_value(two, "pointTwo"), "x") == .8);
    for (NSUInteger down = 0; down <= 1; down++) {
      xpc_object_t button = payload(SPDTUButtonMessage(0x40, down), "IndigoButtonEvent");
      unsignedValue(button, "usagePage", 0x0c);
      unsignedValue(button, "usageCode", 0x40);
      unsignedValue(button, "state", down ? 1 : 2);
      xpc_object_t key = payload(SPDTUKeyMessage(0x04, down, NO), "IndigoKeyboardButtonEvent");
      unsignedValue(key, "usageCode", 0x04);
      unsignedValue(key, "state", down ? 1 : 2);
    }
    xpc_object_t probe = SPDTUKeyMessage(0, NO, YES);
    assert(xpc_dictionary_get_bool(probe, "isBarrier"));
    unsignedValue(payload(probe, "IndigoKeyboardButtonEvent"), "usageCode", 0);
    unsignedValue(xpc_dictionary_get_value(probe, "payload"), "state", 2);
    puts("DTUHID typed wire contract passed");
  }
}
