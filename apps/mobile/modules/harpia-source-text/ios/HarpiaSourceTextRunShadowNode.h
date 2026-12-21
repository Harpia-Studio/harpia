#pragma once

#include <react/renderer/components/HarpiaSourceTextSpec/EventEmitters.h>
#include <react/renderer/components/HarpiaSourceTextSpec/Props.h>
#include <react/renderer/components/HarpiaSourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char HarpiaSourceTextRunComponentName[];

using HarpiaSourceTextRunShadowNode =
    ConcreteViewShadowNode<HarpiaSourceTextRunComponentName, HarpiaSourceTextRunProps,
                           HarpiaSourceTextRunEventEmitter, HarpiaSourceTextRunState>;
} // namespace facebook::react
