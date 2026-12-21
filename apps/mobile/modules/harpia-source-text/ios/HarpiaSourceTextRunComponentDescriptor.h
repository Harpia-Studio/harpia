#pragma once

#include "HarpiaSourceTextRunShadowNode.h"

#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>

namespace facebook::react {
using HarpiaSourceTextRunComponentDescriptor =
    ConcreteComponentDescriptor<HarpiaSourceTextRunShadowNode>;

void HarpiaSourceTextRunSpec_registerComponentDescriptorsFromCodegen(
    std::shared_ptr<const ComponentDescriptorProviderRegistry> registry);
} // namespace facebook::react
