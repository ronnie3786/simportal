#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <xpc/xpc.h>

BOOL SPUsesDTUHID(void);
NSString *SPDTUHIDCompatibilityError(void);
xpc_object_t SPDTUTouchMessage(uint64_t phase, CGPoint point, const CGPoint *secondPoint);
xpc_object_t SPDTUButtonMessage(uint64_t usage, BOOL down);
xpc_object_t SPDTUKeyMessage(uint64_t usage, BOOL down, BOOL barrier);

// Confined to simbridge's serial input queue, except for its synchronized error state.
@interface SPDTUHIDClient : NSObject
@property (nonatomic, readonly) BOOL healthy;
+ (instancetype)connectToDevice:(id)device attempts:(NSUInteger)attempts error:(NSString **)error;
- (BOOL)sendMessage:(xpc_object_t)message error:(NSString **)error;
@end
