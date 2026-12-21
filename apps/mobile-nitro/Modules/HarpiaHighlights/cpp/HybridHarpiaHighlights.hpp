#pragma once

#include <HarpiaHighlights/HybridHarpiaHighlightsSpec.hpp>

namespace margelo::nitro::app::harpiahighlights {

class HybridHarpiaHighlights : public HybridHarpiaHighlightsSpec {
public:
  HybridHarpiaHighlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
};

} // namespace margelo::nitro::app::harpiahighlights
