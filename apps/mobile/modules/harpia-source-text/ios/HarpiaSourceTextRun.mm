#import "HarpiaSourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "HarpiaSourceTextRunComponentDescriptor.h"
#import <react/renderer/components/HarpiaSourceTextSpec/Props.h>
#import <react/renderer/components/HarpiaSourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface HarpiaSourceTextRun () <RCTT3SourceTextRunViewProtocol>

@end

@implementation HarpiaSourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      HarpiaSourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const HarpiaSourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<HarpiaSourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<HarpiaSourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> HarpiaSourceTextRunCls(void) {
  return HarpiaSourceTextRun.class;
}

@end
