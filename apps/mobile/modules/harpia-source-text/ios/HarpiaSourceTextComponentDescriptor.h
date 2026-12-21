#pragma once

#include "HarpiaSourceTextShadowNode.h"

#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>

namespace facebook::react {
using HarpiaSourceTextComponentDescriptor =
    ConcreteComponentDescriptor<HarpiaSourceTextShadowNode>;

void HarpiaSourceTextSpec_registerComponentDescriptorsFromCodegen(
    std::shared_ptr<const ComponentDescriptorProviderRegistry> registry);
} // namespace facebook::react
