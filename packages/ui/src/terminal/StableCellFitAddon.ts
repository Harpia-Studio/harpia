import { FitAddon, type ITerminalDimensions } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

interface InternalRenderDims {
  css?: { cell?: { width?: number; height?: number } };
  device?: { cell?: { width?: number; height?: number } };
}

interface InternalTerminalCore {
  _renderService?: { dimensions?: InternalRenderDims };
  viewport?: { scrollBarWidth?: number };
}

/**
 * Computes stable `cols`/`rows` directly from device/CSS cell metrics and the container box
 * to avoid the column-count drift present in stock `FitAddon` (`canvas.width / cols`).
 */
export class StableCellFitAddon extends FitAddon {
  private attachedTerminal: Terminal | null = null;

  override activate(terminal: Terminal): void {
    this.attachedTerminal = terminal;
    super.activate(terminal);
  }

  override dispose(): void {
    this.attachedTerminal = null;
    super.dispose();
  }

  override proposeDimensions(): ITerminalDimensions | undefined {
    const term = this.attachedTerminal;
    const host = term?.element?.parentElement;
    if (!term || !host) {
      return super.proposeDimensions();
    }

    const rect = host.getBoundingClientRect();
    if (rect.width < 16 || rect.height < 16) {
      return undefined;
    }

    const core = (term as unknown as { _core?: InternalTerminalCore })._core;
    const dims = core?._renderService?.dimensions;
    const dpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;

    const cellWidth =
      dims?.css?.cell?.width && dims.css.cell.width > 0
        ? dims.css.cell.width
        : dims?.device?.cell?.width && dims.device.cell.width > 0
          ? dims.device.cell.width / dpr
          : 0;
    const cellHeight =
      dims?.css?.cell?.height && dims.css.cell.height > 0
        ? dims.css.cell.height
        : dims?.device?.cell?.height && dims.device.cell.height > 0
          ? dims.device.cell.height / dpr
          : 0;

    if (cellWidth <= 0 || cellHeight <= 0) {
      return super.proposeDimensions();
    }

    const style = window.getComputedStyle(host);
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const scrollbar = core?.viewport?.scrollBarWidth ?? 14;

    const availW = Math.max(0, rect.width - padX - scrollbar);
    const availH = Math.max(0, rect.height - padY);
    if (availW < cellWidth * 2 || availH < cellHeight) {
      return undefined;
    }
    const cols = Math.floor(availW / cellWidth);
    const rows = Math.floor(availH / cellHeight);
    return { cols, rows };
  }
}
