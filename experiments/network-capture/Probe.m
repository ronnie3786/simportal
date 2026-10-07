#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <Security/Security.h>

// Ordinary synthetic network client. Capture code lives exclusively in the host.
@interface Probe : UIResponder <UIApplicationDelegate, NSURLSessionDataDelegate>
@property (nonatomic, strong) UIWindow *window;
@property NSURLSession *session;
@property NSURLSession *pinnedSession;
@property NSFileHandle *log;
@property WKWebView *web;
@end

@implementation Probe
- (void)record:(NSDictionary *)record {
    NSMutableDictionary *entry = [record mutableCopy];
    entry[@"time"] = @([NSDate date].timeIntervalSince1970);
    NSData *data = [NSJSONSerialization dataWithJSONObject:entry options:0 error:nil];
    @synchronized (self) {
        [self.log writeData:data];
        [self.log writeData:[@"\n" dataUsingEncoding:NSUTF8StringEncoding]];
    }
}
- (BOOL)application:(UIApplication *)app didFinishLaunchingWithOptions:(NSDictionary *)options {
    NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:@"Documents/probe.jsonl"];
    [[NSFileManager defaultManager] createFileAtPath:path contents:nil attributes:nil];
    self.log = [NSFileHandle fileHandleForWritingAtPath:path];
    self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
    UIViewController *view = [UIViewController new];
    view.view.backgroundColor = UIColor.systemBackgroundColor;
    self.web = [[WKWebView alloc] initWithFrame:view.view.bounds];
    [view.view addSubview:self.web];
    self.window.rootViewController = view;
    [self.window makeKeyAndVisible];
    NSURLSessionConfiguration *config = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    config.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    self.session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:nil];
    self.pinnedSession = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:nil];
    NSString *base = NSProcessInfo.processInfo.environment[@"SIMPORTAL_PROBE_BASE_URL"] ?: @"https://127.0.0.1:19443";
    [self record:@{@"kind": @"launched"}];
    for (NSString *route in @[@"/json", @"/sse", @"/gzip-sse", @"/large", @"/pinned"]) {
        NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:[base stringByAppendingString:route]]];
        if ([route isEqualToString:@"/json"]) {
            request.HTTPMethod = @"POST";
            request.HTTPBody = [@"{\"message\":\"synthetic-request\",\"password\":\"synthetic-secret\"}" dataUsingEncoding:NSUTF8StringEncoding];
            [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
            [request setValue:@"Bearer synthetic-secret" forHTTPHeaderField:@"Authorization"];
        }
        NSURLSession *session = [route isEqualToString:@"/pinned"] ? self.pinnedSession : self.session;
        [[session dataTaskWithRequest:request] resume];
    }
    [self.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:[base stringByAppendingString:@"/webkit"]]]];
    return YES;
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSURLSessionResponseDisposition))completion {
    [self record:@{@"kind": @"response", @"path":task.originalRequest.URL.path, @"status":@(((NSHTTPURLResponse *)response).statusCode)}];
    completion(NSURLSessionResponseAllow);
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
    [self record:@{@"kind":@"chunk", @"path":task.originalRequest.URL.path, @"bytes":@(data.length), @"text":[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"[split UTF8]"}];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    [self record:@{@"kind":@"complete", @"path":task.originalRequest.URL.path, @"error": error ? @(error.code) : @0}];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))completion {
    if ([task.originalRequest.URL.path isEqualToString:@"/pinned"] && [challenge.protectionSpace.authenticationMethod isEqualToString:NSURLAuthenticationMethodServerTrust]) {
        SecTrustRef trust = challenge.protectionSpace.serverTrust;
        CFArrayRef chain = SecTrustCopyCertificateChain(trust);
        SecCertificateRef leaf = chain && CFArrayGetCount(chain) ? (SecCertificateRef)CFArrayGetValueAtIndex(chain, 0) : NULL;
        NSData *actual = leaf ? CFBridgingRelease(SecCertificateCopyData(leaf)) : nil;
        NSData *expected = [NSData dataWithContentsOfFile:[[NSBundle mainBundle] pathForResource:@"server" ofType:@"der"]];
        BOOL matches = actual && [actual isEqual:expected] && SecTrustEvaluateWithError(trust, NULL);
        if (chain) CFRelease(chain);
        [self record:@{@"kind":@"pin", @"matches":@(matches)}];
        completion(matches ? NSURLSessionAuthChallengeUseCredential : NSURLSessionAuthChallengeCancelAuthenticationChallenge, matches ? [NSURLCredential credentialForTrust:trust] : nil);
    } else {
        completion(NSURLSessionAuthChallengePerformDefaultHandling, nil);
    }
}
@end

int main(int argc, char *argv[]) {
    @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass(Probe.class)); }
}
