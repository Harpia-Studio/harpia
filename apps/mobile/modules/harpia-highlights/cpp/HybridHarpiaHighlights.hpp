#pragma once

#include "HybridHarpiaHighlightsSpec.hpp"

namespace margelo::nitro::harpiahighlights {

class HybridHarpiaHighlights : public HybridHarpiaHighlightsSpec {
public:
  HybridHarpiaHighlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::harpiahighlights
