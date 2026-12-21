#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface HarpiaSourceTextManager : RCTViewManager
@end

@implementation HarpiaSourceTextManager

RCT_EXPORT_MODULE(HarpiaSourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface HarpiaSourceTextRunManager : RCTViewManager
@end

@implementation HarpiaSourceTextRunManager

RCT_EXPORT_MODULE(HarpiaSourceTextRun)

- (UIView *)view {
  return nil;
}

@end
