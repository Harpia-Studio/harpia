import type {
  EnvironmentId,
  StudioUiManifest,
  StudioUiThemeMode,
  StudioUiVariantSpec,
  StudioUiViewportPreset,
} from "@harpia/contracts";
import { STUDIO_BRIDGE_METHODS } from "@harpia/shared/studioArtifact";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  Columns2Icon,
  Maximize2Icon,
  MonitorIcon,
  RotateCcwIcon,
  SmartphoneIcon,
  TabletIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { observeResize } from "~/lib/observeResize";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { StudioTooltip } from "../collab/StudioTooltip";
import { Dialog, DialogClose, DialogPopup } from "../ui/dialog";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

type DeviceFrameKind =
  | "iphone"
  | "android"
  | "frameless"
  | "tablet"
  | "hd720"
  | "fhd1080"
  | "qhd2k"
  | "uhd4k"
  | "desktop";

const STUDIO_RUNTIME_RESET_STYLE = `<style id="harpia-studio-reset">
*{scrollbar-width:none !important;}
*::-webkit-scrollbar{display:none !important;width:0 !important;height:0 !important;}
html{padding:0 !important;margin:0 !important;width:100%;height:100%;min-height:100%;overflow-x:clip !important;}
body{margin:0;width:100%;min-height:100%;}
.harpia-diff-highlight [data-harpia-changed-region="true"],
.harpia-diff-highlight [data-harpia-changed-region="true"] > *{
  outline:2px solid #d9531e !important;
  outline-offset:2px !important;
  box-shadow:0 0 0 4px rgba(217,83,30,0.18) !important;
}
</style>`;

const STUDIO_SRCDOC_CACHE = new Map<string, string>();
const MAX_SRCDOC_CACHE = 24;

function readCachedSrcDoc(attachmentId: string): string | null {
  const hit = STUDIO_SRCDOC_CACHE.get(attachmentId);
  if (hit === undefined) return null;
  // Refresh LRU recency
  STUDIO_SRCDOC_CACHE.delete(attachmentId);
  STUDIO_SRCDOC_CACHE.set(attachmentId, hit);
  return hit;
}

function writeCachedSrcDoc(attachmentId: string, html: string): void {
  if (STUDIO_SRCDOC_CACHE.has(attachmentId)) {
    STUDIO_SRCDOC_CACHE.delete(attachmentId);
  } else if (STUDIO_SRCDOC_CACHE.size >= MAX_SRCDOC_CACHE) {
    const oldest = STUDIO_SRCDOC_CACHE.keys().next().value;
    if (oldest !== undefined) STUDIO_SRCDOC_CACHE.delete(oldest);
  }
  STUDIO_SRCDOC_CACHE.set(attachmentId, html);
}

const STUDIO_COLLAB_BRIDGE_SCRIPT = `<script id="harpia-studio-ctxmenu">(function(){
if(window.__harpiaCollabBridge)return;window.__harpiaCollabBridge=true;
var tool="interact",pins=[],pending=null,drag=null,observedHost=null,ro=null;
function withCollapsedLayer(fn){
  var layer=document.getElementById("harpia-collab-pin-layer");
  var prev=layer?layer.style.display:"";
  if(layer)layer.style.display="none";
  try{return fn();}finally{if(layer)layer.style.display=prev;}
}
function findScrollHost(){
  return withCollapsedLayer(function(){
    var de=document.scrollingElement||document.documentElement;
    if(de&&de.scrollHeight>de.clientHeight+4)return {el:document.body,win:true};
    var best=null,bestArea=0;
    var all=document.body?document.body.querySelectorAll("*"):[];
    for(var i=0;i<all.length;i++){
      var n=all[i];
      if(n.id==="harpia-collab-pin-layer"||n.id==="harpia-collab-capture-layer")continue;
      if(n.scrollHeight>n.clientHeight+8){
        var st=getComputedStyle(n);
        if(st.overflowY==="auto"||st.overflowY==="scroll"||st.overflowY==="overlay"){
          var r=n.getBoundingClientRect(),area=r.width*r.height;
          if(area>bestArea){bestArea=area;best=n;}
        }
      }
    }
    return best?{el:best,win:false}:{el:document.body,win:true};
  });
}
function clientToDocPct(cx,cy){
  return withCollapsedLayer(function(){
    var h=findScrollHost(),el=h.el||document.body;
    if(h.win){
      var w=Math.max(1,document.documentElement.scrollWidth||window.innerWidth);
      var sh=Math.max(1,document.documentElement.scrollHeight||window.innerHeight);
      return {
        xPct:Math.max(0.5,Math.min(99.5,Math.round((cx+window.scrollX)/w*1000)/10)),
        yPct:Math.max(0.5,Math.min(99.5,Math.round((cy+window.scrollY)/sh*1000)/10))
      };
    }
    var r=el.getBoundingClientRect();
    var w=Math.max(1,el.scrollWidth||r.width);
    var sh=Math.max(1,el.scrollHeight||r.height);
    return {
      xPct:Math.max(0.5,Math.min(99.5,Math.round((cx-r.left+el.scrollLeft)/w*1000)/10)),
      yPct:Math.max(0.5,Math.min(99.5,Math.round((cy-r.top+el.scrollTop)/sh*1000)/10))
    };
  });
}
function ensureLayer(){
  var measured=withCollapsedLayer(function(){
    var h=findScrollHost(),host=h.el||document.body;
    if(!host)return null;
    var w=h.win?Math.max(document.documentElement.scrollWidth,window.innerWidth):Math.max(host.scrollWidth,host.clientWidth);
    var sh=h.win?Math.max(document.documentElement.scrollHeight,window.innerHeight):Math.max(host.scrollHeight,host.clientHeight);
    return {host:host,w:w,sh:sh};
  });
  if(!measured)return null;
  var host=measured.host;
  if(getComputedStyle(host).position==="static"){host.style.position="relative";}
  var layer=document.getElementById("harpia-collab-pin-layer");
  if(!layer){
    layer=document.createElement("div");
    layer.id="harpia-collab-pin-layer";
    layer.style.cssText="position:absolute;top:0;left:0;pointer-events:none;z-index:99990;";
  }
  if(layer.parentNode!==host){host.appendChild(layer);}
  layer.style.width=measured.w+"px";
  layer.style.height=measured.sh+"px";
  if(typeof ResizeObserver==="function"&&observedHost!==host){
    if(ro)ro.disconnect();
    observedHost=host;
    ro=new ResizeObserver(function(){render();});
    ro.observe(host);
    if(document.body&&document.body!==host)ro.observe(document.body);
  }
  return layer;
}
function ensureCapture(){
  var cap=document.getElementById("harpia-collab-capture-layer");
  if(tool!=="area")drag=null;
  if(tool==="interact"){if(cap)cap.remove();return;}
  if(!cap){
    cap=document.createElement("div");
    cap.id="harpia-collab-capture-layer";
    cap.style.cssText="position:fixed;inset:0;z-index:99995;cursor:crosshair;background:rgba(245,158,11,0.04);user-select:none;";
    cap.addEventListener("pointerdown",function(e){
      if(e.button!==0)return;
      e.preventDefault();
      var pt=clientToDocPct(e.clientX,e.clientY);
      if(tool==="pin"){
        window.parent.postMessage({type:"harpia-collab-pin-drop",xPct:pt.xPct,yPct:pt.yPct},"*");
        return;
      }
      if(tool==="area"){
        cap.setPointerCapture(e.pointerId);
        drag={sx:pt.xPct,sy:pt.yPct,cx:pt.xPct,cy:pt.yPct};
        render();
      }
    });
    cap.addEventListener("pointermove",function(e){
      if(!drag)return;
      var pt=clientToDocPct(e.clientX,e.clientY);
      drag.cx=pt.xPct;drag.cy=pt.yPct;
      render();
    });
    var finishDrag=function(){
      if(!drag)return;
      var left=Math.min(drag.sx,drag.cx),top=Math.min(drag.sy,drag.cy);
      var w=Math.abs(drag.cx-drag.sx),h=Math.abs(drag.cy-drag.sy);
      drag=null;
      render();
      var payload={type:"harpia-collab-pin-drop",xPct:left,yPct:top};
      if(w>=2&&h>=2){payload.widthPct=Math.min(98,Math.round(w*10)/10);payload.heightPct=Math.min(98,Math.round(h*10)/10);}
      window.parent.postMessage(payload,"*");
    };
    cap.addEventListener("pointerup",finishDrag);
    cap.addEventListener("pointercancel",function(){drag=null;render();});
    document.body.appendChild(cap);
  }
}
function render(){
  var layer=ensureLayer();
  if(!layer)return;
  layer.innerHTML="";
  for(var i=0;i<pins.length;i++){
    var p=pins[i];
    var isArea=typeof p.widthPct==="number"&&typeof p.heightPct==="number"&&p.widthPct>=2&&p.heightPct>=2;
    var btn=document.createElement("button");
    btn.type="button";
    btn.dataset.pinId=p.pinId;
    btn.addEventListener("click",function(ev){
      ev.stopPropagation();
      window.parent.postMessage({type:"harpia-collab-pin-select",pinId:this.dataset.pinId},"*");
    });
    var resolved=p.status==="resolved";
    var bg=resolved?"#52525b":"#eab308";
    var fg=resolved?"#e4e4e7":"#18181b";
    if(isArea){
      btn.style.cssText="position:absolute;pointer-events:auto;cursor:pointer;border-radius:6px;box-sizing:border-box;left:"+p.xPct+"%;top:"+p.yPct+"%;width:"+p.widthPct+"%;height:"+p.heightPct+"%;border:2px solid "+(resolved?"rgba(113,113,122,0.6)":"#eab308")+";background:"+(resolved?"rgba(113,113,122,0.12)":p.active?"rgba(234,179,8,0.22)":"rgba(234,179,8,0.12)")+";padding:0;";
      var tag=document.createElement("span");
      tag.textContent=String(p.index);
      tag.style.cssText="position:absolute;top:-10px;left:-10px;width:20px;height:20px;border-radius:9999px;display:flex;align-items:center;justify-content:center;font:700 10px/1 system-ui,sans-serif;background:"+bg+";color:"+fg+";border:1.5px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.35);";
      btn.appendChild(tag);
    }else{
      btn.textContent=String(p.index);
      btn.style.cssText="position:absolute;pointer-events:auto;cursor:pointer;transform:translate(-50%,-50%);transition:transform 140ms cubic-bezier(0.23,1,0.32,1);left:"+p.xPct+"%;top:"+p.yPct+"%;width:24px;height:24px;border-radius:9999px;display:flex;align-items:center;justify-content:center;font:700 11px/1 system-ui,sans-serif;background:"+bg+";color:"+fg+";border:2px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.35);padding:0;"+(p.active?"outline:3px solid rgba(234,179,8,0.5);":"");
    }
    layer.appendChild(btn);
  }
  if(pending){
    var isPA=typeof pending.widthPct==="number"&&typeof pending.heightPct==="number"&&pending.widthPct>=2&&pending.heightPct>=2;
    var el=document.createElement("div");
    if(isPA){
      el.style.cssText="position:absolute;pointer-events:none;border-radius:6px;box-sizing:border-box;left:"+pending.xPct+"%;top:"+pending.yPct+"%;width:"+pending.widthPct+"%;height:"+pending.heightPct+"%;border:2px solid #eab308;background:rgba(234,179,8,0.18);box-shadow:0 0 0 3px rgba(234,179,8,0.25);";
    }else{
      el.textContent="+";
      el.style.cssText="position:absolute;pointer-events:none;transform:translate(-50%,-50%);left:"+pending.xPct+"%;top:"+pending.yPct+"%;width:24px;height:24px;border-radius:9999px;display:flex;align-items:center;justify-content:center;font:700 13px/1 system-ui,sans-serif;background:#eab308;color:#18181b;border:2px solid #fff;box-shadow:0 0 0 4px rgba(234,179,8,0.35);";
    }
    layer.appendChild(el);
  }
  if(drag){
    var box=document.createElement("div");
    box.style.cssText="position:absolute;pointer-events:none;border-radius:6px;box-sizing:border-box;left:"+Math.min(drag.sx,drag.cx)+"%;top:"+Math.min(drag.sy,drag.cy)+"%;width:"+Math.abs(drag.cx-drag.sx)+"%;height:"+Math.abs(drag.cy-drag.sy)+"%;border:2px dashed #eab308;background:rgba(234,179,8,0.16);";
    layer.appendChild(box);
  }
}
window.addEventListener("contextmenu",function(e){
  if(window.parent&&window.parent!==window){
    e.preventDefault();
    var pt=clientToDocPct(e.clientX,e.clientY);
    window.parent.postMessage({type:"harpia-collab-pin-drop",xPct:pt.xPct,yPct:pt.yPct},"*");
  }
});
window.addEventListener("message",function(e){
  if(e.source!==window.parent)return;
  var d=e.data;
  if(!d||d.type!=="harpia-collab-sync")return;
  tool=d.tool||"interact";
  if(tool!=="area")drag=null;
  pins=Array.isArray(d.pins)?d.pins:[];
  pending=d.pending||null;
  ensureCapture();
  render();
});
window.addEventListener("resize",render);
})();</script>`;

function normalizeStudioPreviewHtml(html: string): string {
  let out = html;
  if (/<style\s+id=["']harpia-studio-reset["'][^>]*>[\s\S]*?<\/style>/i.test(out)) {
    out = out.replace(
      /<style\s+id=["']harpia-studio-reset["'][^>]*>[\s\S]*?<\/style>/i,
      STUDIO_RUNTIME_RESET_STYLE,
    );
  } else {
    out = /<\/head>/i.test(out)
      ? out.replace(/<\/head>/i, `${STUDIO_RUNTIME_RESET_STYLE}</head>`)
      : `${out}${STUDIO_RUNTIME_RESET_STYLE}`;
  }
  if (!out.includes("harpia-studio-ctxmenu")) {
    out = /<\/body>/i.test(out)
      ? out.replace(/<\/body>/i, `${STUDIO_COLLAB_BRIDGE_SCRIPT}</body>`)
      : `${out}${STUDIO_COLLAB_BRIDGE_SCRIPT}`;
  }
  if (!out.includes("el.dataset.theme=mode")) {
    out = out.replace(
      "el.dataset.harpiaTheme=mode;",
      "el.dataset.harpiaTheme=mode;el.dataset.theme=mode;",
    );
  }
  return out;
}

const DEVICE_SPECS: Readonly<
  Record<
    DeviceFrameKind,
    {
      readonly screenW: number | null;
      readonly screenH: number;
      readonly bezelPx: number;
      readonly outerRadiusPx: number;
      readonly innerRadiusPx: number;
    }
  >
> = {
  iphone: {
    screenW: 390,
    screenH: 844,
    bezelPx: 10,
    outerRadiusPx: 50,
    innerRadiusPx: 40,
  },
  android: {
    screenW: 412,
    screenH: 915,
    bezelPx: 8,
    outerRadiusPx: 38,
    innerRadiusPx: 30,
  },
  frameless: {
    screenW: 390,
    screenH: 844,
    bezelPx: 0,
    outerRadiusPx: 12,
    innerRadiusPx: 12,
  },
  tablet: {
    screenW: 768,
    screenH: 960,
    bezelPx: 12,
    outerRadiusPx: 30,
    innerRadiusPx: 18,
  },
  hd720: {
    screenW: 1280,
    screenH: 720,
    bezelPx: 0,
    outerRadiusPx: 10,
    innerRadiusPx: 10,
  },
  fhd1080: {
    screenW: 1920,
    screenH: 1080,
    bezelPx: 0,
    outerRadiusPx: 10,
    innerRadiusPx: 10,
  },
  qhd2k: {
    screenW: 2560,
    screenH: 1440,
    bezelPx: 0,
    outerRadiusPx: 12,
    innerRadiusPx: 12,
  },
  uhd4k: {
    screenW: 3840,
    screenH: 2160,
    bezelPx: 0,
    outerRadiusPx: 14,
    innerRadiusPx: 14,
  },
  desktop: {
    screenW: null,
    screenH: 760,
    bezelPx: 0,
    outerRadiusPx: 10,
    innerRadiusPx: 10,
  },
};

function defaultDeviceForViewport(preset: StudioUiViewportPreset): DeviceFrameKind {
  switch (preset) {
    case "mobile":
      return "iphone";
    case "compact":
      return "frameless";
    case "tablet":
      return "tablet";
    case "desktop":
      return "desktop";
  }
}

function shortVariantLabel(
  label: string,
  idx: number,
  isBaseline: boolean,
  baseLabel: string,
): string {
  if (isBaseline) return baseLabel;
  const prefix = /^(V\d+|\d+)\b/i.exec(label.trim());
  if (prefix?.[1]) {
    return prefix[1].toUpperCase().startsWith("V") ? prefix[1].toUpperCase() : `V${prefix[1]}`;
  }
  return `V${idx}`;
}

export interface StudioUiOverlayPin {
  readonly pinId: string;
  readonly variantId: string;
  readonly index: number;
  readonly xPct: number;
  readonly yPct: number;
  readonly widthPct?: number | undefined;
  readonly heightPct?: number | undefined;
  readonly status: "open" | "resolved";
  readonly active: boolean;
}

export interface StudioUiPendingPin {
  readonly variantId: string;
  readonly xPct: number;
  readonly yPct: number;
  readonly widthPct?: number | undefined;
  readonly heightPct?: number | undefined;
}

function ScaledVariantStage(props: {
  readonly environmentId: EnvironmentId;
  readonly variant: StudioUiVariantSpec;
  readonly inlineHtml?: string | undefined;
  readonly device: DeviceFrameKind;
  readonly theme: StudioUiThemeMode;
  readonly stateId: string;
  readonly fixture: unknown;
  readonly diffHighlight: boolean;
  readonly replayTick: number;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly splitColumns: number;
  readonly collabTool?: "interact" | "pin" | "area" | undefined;
  readonly collabPins?: ReadonlyArray<StudioUiOverlayPin> | undefined;
  readonly pendingCollabPin?: StudioUiPendingPin | null | undefined;
  readonly onCollabPinDrop?:
    | ((pos: {
        readonly variantId: string;
        readonly xPct: number;
        readonly yPct: number;
        readonly widthPct?: number | undefined;
        readonly heightPct?: number | undefined;
      }) => void)
    | undefined;
  readonly onCollabPinSelect?: ((pinId: string) => void) | undefined;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const resource = {
    _tag: "attachment" as const,
    attachmentId: props.variant.attachmentId,
    fileName: `${props.variant.id}.html`,
    mimeType: "text/html",
    disposition: "inline" as const,
  };

  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [srcDocHtml, setSrcDocHtml] = useState<string | null>(() =>
    props.inlineHtml
      ? normalizeStudioPreviewHtml(props.inlineHtml)
      : readCachedSrcDoc(props.variant.attachmentId),
  );
  const [fetchFailed, setFetchFailed] = useState(false);
  const assetUrl = useLongLivedAssetUrl(
    props.inlineHtml || srcDocHtml !== null || loadedUrl !== null ? null : props.environmentId,
    resource,
  );
  if (srcDocHtml === null && loadedUrl === null && assetUrl._tag === "Success") {
    setLoadedUrl(assetUrl.url);
  }

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- fetches variant HTML once per attachment (LRU cached) so CSS reset is guaranteed on first paint and variant switches are instant
  useEffect(() => {
    if (srcDocHtml !== null || !loadedUrl) return;
    let cancelled = false;
    void fetch(loadedUrl)
      .then((res) => (res.ok ? res.text() : null))
      .then((html) => {
        if (cancelled) return;
        if (typeof html === "string" && html.length > 0) {
          const normalized = normalizeStudioPreviewHtml(html);
          writeCachedSrcDoc(props.variant.attachmentId, normalized);
          setSrcDocHtml(normalized);
        } else {
          setFetchFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setFetchFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [loadedUrl, srcDocHtml, props.variant.attachmentId]);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- pushes live theme/state/diff commands into the sandboxed iframe over postMessage
  useEffect(() => {
    if (srcDocHtml === null && !loadedUrl) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      { jsonrpc: "2.0", method: STUDIO_BRIDGE_METHODS.setTheme, params: { mode: props.theme } },
      "*",
    );
    win.postMessage(
      {
        jsonrpc: "2.0",
        method: STUDIO_BRIDGE_METHODS.setState,
        params: { state: props.stateId, fixture: props.fixture },
      },
      "*",
    );
    win.postMessage(
      {
        jsonrpc: "2.0",
        method: STUDIO_BRIDGE_METHODS.setDiffHighlight,
        params: { enabled: props.diffHighlight },
      },
      "*",
    );
  }, [srcDocHtml, loadedUrl, props.theme, props.stateId, props.fixture, props.diffHighlight]);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- sends replay signal to the sandboxed iframe on user click
  useEffect(() => {
    if (props.replayTick === 0 || (srcDocHtml === null && !loadedUrl)) return;
    iframeRef.current?.contentWindow?.postMessage(
      { jsonrpc: "2.0", method: STUDIO_BRIDGE_METHODS.replay, params: {} },
      "*",
    );
  }, [props.replayTick, srcDocHtml, loadedUrl]);

  const variantPins = (props.collabPins ?? []).filter((p) => p.variantId === props.variant.id);
  const variantPending =
    props.pendingCollabPin && props.pendingCollabPin.variantId === props.variant.id
      ? props.pendingCollabPin
      : null;

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- pushes scroll-anchored Collab pins, pending pin, and active review tool into the iframe document
  useEffect(() => {
    if (srcDocHtml === null && !loadedUrl) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: "harpia-collab-sync",
        tool: props.collabTool ?? "interact",
        pins: variantPins,
        pending: variantPending,
      },
      "*",
    );
  }, [srcDocHtml, loadedUrl, props.collabTool, variantPins, variantPending]);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- receives document-space pin drops and pin clicks scoped to this specific iframe
  useEffect(() => {
    const onDrop = props.onCollabPinDrop;
    const onSelect = props.onCollabPinSelect;
    if (!onDrop && !onSelect) return;
    const onMessage = (event: MessageEvent) => {
      const iframe = iframeRef.current;
      if (!iframe || event.source !== iframe.contentWindow) return;
      const data = event.data as {
        readonly type?: string;
        readonly xPct?: number;
        readonly yPct?: number;
        readonly widthPct?: number;
        readonly heightPct?: number;
        readonly pinId?: string;
      } | null;
      if (data?.type === "harpia-collab-pin-drop" && onDrop) {
        if (typeof data.xPct !== "number" || typeof data.yPct !== "number") return;
        onDrop({
          variantId: props.variant.id,
          xPct: data.xPct,
          yPct: data.yPct,
          ...(typeof data.widthPct === "number" ? { widthPct: data.widthPct } : {}),
          ...(typeof data.heightPct === "number" ? { heightPct: data.heightPct } : {}),
        });
      } else if (data?.type === "harpia-collab-pin-select" && onSelect) {
        if (typeof data.pinId === "string") onSelect(data.pinId);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [props.onCollabPinDrop, props.onCollabPinSelect, props.variant.id]);

  const spec = DEVICE_SPECS[props.device];
  const isPhone = props.device === "iphone" || props.device === "android";
  const padX = props.splitColumns > 1 ? 16 : 24;
  const padY = 20;
  const availW = Math.max(
    180,
    Math.floor((props.stageWidth - padX * (props.splitColumns + 1)) / props.splitColumns),
  );
  const availH = Math.max(220, props.stageHeight - padY * 2);

  const outerW = spec.screenW !== null ? spec.screenW + spec.bezelPx * 2 : availW;
  const outerH =
    spec.screenW !== null
      ? spec.screenH + spec.bezelPx * 2
      : Math.max(availH, Math.min(920, Math.round(props.variant.height)));
  const scale = spec.screenW !== null ? Math.min(1, availW / outerW, availH / outerH) : 1;
  const scaledW = Math.round(outerW * scale);
  const scaledH = Math.round(outerH * scale);
  const screenBg = props.theme === "light" ? "#ffffff" : "#0f1115";

  return (
    <div className="flex flex-col items-center justify-center">
      <div
        className="relative shrink-0"
        style={{
          width: `${scaledW}px`,
          height: `${scaledH}px`,
          contain: "layout style",
        }}
      >
        <div
          className={
            spec.bezelPx > 0
              ? "relative origin-top-left ring-1 ring-white/15 shadow-2xl"
              : "relative origin-top-left overflow-hidden border border-border bg-background shadow-sm"
          }
          style={{
            width: `${outerW}px`,
            height: `${outerH}px`,
            padding: `${spec.bezelPx}px`,
            borderRadius: `${spec.outerRadiusPx}px`,
            backgroundColor:
              spec.bezelPx > 0 ? (props.device === "iphone" ? "#1c1c1e" : "#18181b") : undefined,
            transform: scale < 1 ? `scale(${scale})` : undefined,
            willChange: scale < 1 ? "transform" : undefined,
          }}
        >
          {/* Hardware side buttons for authentic iPhone / Android silhouettes */}
          {props.device === "iphone" ? (
            <>
              <div
                aria-hidden
                className="pointer-events-none absolute top-[112px] -left-[3px] h-7 w-[3px] rounded-l-xs"
                style={{ backgroundColor: "#2c2c2e" }}
              />
              <div
                aria-hidden
                className="pointer-events-none absolute top-[156px] -left-[3px] h-12 w-[3px] rounded-l-xs"
                style={{ backgroundColor: "#2c2c2e" }}
              />
              <div
                aria-hidden
                className="pointer-events-none absolute top-[214px] -left-[3px] h-12 w-[3px] rounded-l-xs"
                style={{ backgroundColor: "#2c2c2e" }}
              />
              <div
                aria-hidden
                className="pointer-events-none absolute top-[174px] -right-[3px] h-16 w-[3px] rounded-r-xs"
                style={{ backgroundColor: "#2c2c2e" }}
              />
            </>
          ) : props.device === "android" ? (
            <>
              <div
                aria-hidden
                className="pointer-events-none absolute top-[168px] -right-[3px] h-14 w-[3px] rounded-r-xs"
                style={{ backgroundColor: "#27272a" }}
              />
              <div
                aria-hidden
                className="pointer-events-none absolute top-[240px] -right-[3px] h-9 w-[3px] rounded-r-xs"
                style={{ backgroundColor: "#27272a" }}
              />
            </>
          ) : null}

          {/* Inner screen container with mathematically concentric radius and clip-path for crisp scaled corners */}
          <div
            className="relative h-full w-full overflow-hidden ring-1 ring-black/60"
            style={{
              borderRadius: `${spec.innerRadiusPx}px`,
              clipPath: `inset(0 round ${spec.innerRadiusPx}px)`,
              backgroundColor: screenBg,
            }}
          >
            {props.device === "iphone" ? (
              <div
                aria-hidden
                className="pointer-events-none absolute top-[10px] left-1/2 z-10 flex h-[22px] w-[88px] -translate-x-1/2 items-center justify-end rounded-full pr-2"
                style={{ backgroundColor: "#09090b" }}
              >
                <span
                  className="size-2.5 rounded-full"
                  style={{ backgroundColor: "#18181b", boxShadow: "inset 0 0 0 1px #27272a" }}
                />
              </div>
            ) : props.device === "android" ? (
              <div
                aria-hidden
                className="pointer-events-none absolute top-[12px] left-1/2 z-10 size-[11px] -translate-x-1/2 rounded-full"
                style={{ backgroundColor: "#09090b", boxShadow: "inset 0 0 0 1.5px #27272a" }}
              />
            ) : null}

            {srcDocHtml !== null || (fetchFailed && loadedUrl !== null) ? (
              <iframe
                ref={iframeRef}
                src={srcDocHtml === null ? (loadedUrl ?? undefined) : undefined}
                srcDoc={srcDocHtml ?? undefined}
                title={props.variant.label}
                sandbox="allow-scripts allow-forms"
                className="block h-full w-full border-0"
                style={{ backgroundColor: screenBg }}
                onLoad={() => {
                  const win = iframeRef.current?.contentWindow;
                  if (!win) return;
                  win.postMessage(
                    {
                      jsonrpc: "2.0",
                      method: STUDIO_BRIDGE_METHODS.setTheme,
                      params: { mode: props.theme },
                    },
                    "*",
                  );
                  win.postMessage(
                    {
                      jsonrpc: "2.0",
                      method: STUDIO_BRIDGE_METHODS.setState,
                      params: { state: props.stateId, fixture: props.fixture },
                    },
                    "*",
                  );
                  win.postMessage(
                    {
                      jsonrpc: "2.0",
                      method: STUDIO_BRIDGE_METHODS.setDiffHighlight,
                      params: { enabled: props.diffHighlight },
                    },
                    "*",
                  );
                  win.postMessage(
                    {
                      type: "harpia-collab-sync",
                      tool: props.collabTool ?? "interact",
                      pins: variantPins,
                      pending: variantPending,
                    },
                    "*",
                  );
                }}
              />
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                <T>Loading preview...</T>
              </div>
            )}

            {isPhone ? (
              <div
                aria-hidden
                className="pointer-events-none absolute bottom-1.5 left-1/2 z-10 h-1 w-28 -translate-x-1/2 rounded-full opacity-35"
                style={{ backgroundColor: props.theme === "light" ? "#18181b" : "#f4f4f5" }}
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

export function StudioUiArtifactCard(props: {
  readonly environmentId: EnvironmentId;
  readonly manifest: StudioUiManifest;
  readonly inlineHtmlByVariantId?: Readonly<Record<string, string>> | undefined;
  readonly mode?: "panel" | "inline";
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
  readonly onActiveVariantChange?: (variantId: string) => void;
  readonly collabTool?: "interact" | "pin" | "area" | undefined;
  readonly collabPins?: ReadonlyArray<StudioUiOverlayPin> | undefined;
  readonly pendingCollabPin?: StudioUiPendingPin | null | undefined;
  readonly onCollabPinDrop?: (pos: {
    readonly variantId: string;
    readonly xPct: number;
    readonly yPct: number;
    readonly widthPct?: number | undefined;
    readonly heightPct?: number | undefined;
  }) => void;
  readonly onCollabPinSelect?: (pinId: string) => void;
  readonly toolbarLeftExtra?: ReactNode;
  readonly headerExtra?: ReactNode;
}) {
  const gt = useGT();
  const {
    manifest,
    onFullscreenChange,
    onActiveVariantChange,
    collabTool,
    collabPins,
    pendingCollabPin,
    onCollabPinDrop,
    onCollabPinSelect,
  } = props;
  const isPanel = props.mode !== "inline";

  const defaultVariantIndex =
    manifest.variants.length > 1 && manifest.variants[0]?.isBaseline ? 1 : 0;
  const [selectedIndex, setSelectedIndex] = useState(defaultVariantIndex);
  const [device, setDevice] = useState<DeviceFrameKind>(() =>
    defaultDeviceForViewport(manifest.defaultViewport),
  );
  const theme = manifest.defaultTheme;
  const [stateId, setStateId] = useState(manifest.states[0]?.id ?? "default");
  const [splitMode, setSplitMode] = useState(false);
  const [prevManifestMeta, setPrevManifestMeta] = useState(() => ({
    artifactId: manifest.artifactId,
    revision: manifest.revision,
    defaultViewport: manifest.defaultViewport,
  }));

  if (
    prevManifestMeta.artifactId !== manifest.artifactId ||
    prevManifestMeta.revision !== manifest.revision
  ) {
    const isNewArtifact = prevManifestMeta.artifactId !== manifest.artifactId;
    const viewportChanged = prevManifestMeta.defaultViewport !== manifest.defaultViewport;
    setPrevManifestMeta({
      artifactId: manifest.artifactId,
      revision: manifest.revision,
      defaultViewport: manifest.defaultViewport,
    });
    if (isNewArtifact) {
      setSelectedIndex(defaultVariantIndex);
      setDevice(defaultDeviceForViewport(manifest.defaultViewport));
      setStateId(manifest.states[0]?.id ?? "default");
      setSplitMode(false);
    } else {
      if (viewportChanged) {
        setDevice(defaultDeviceForViewport(manifest.defaultViewport));
      }
      if (selectedIndex >= manifest.variants.length) {
        setSelectedIndex(defaultVariantIndex);
      }
      if (!manifest.states.some((s) => s.id === stateId)) {
        setStateId(manifest.states[0]?.id ?? "default");
      }
    }
  }
  const diffHighlight = false;
  const [showLint, setShowLint] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [replayTick, setReplayTick] = useState(0);
  const [stageSize, setStageSize] = useState({ width: 520, height: 680 });

  const observeStage = (node: HTMLDivElement | null) => {
    if (!node) return;
    let rafId: number | null = null;
    let pendingW = 0;
    let pendingH = 0;
    const scheduleSync = (width: number, height: number) => {
      pendingW = Math.round(width);
      pendingH = Math.round(height);
      if (pendingW < 80 || pendingH < 80 || rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const w = pendingW;
        const h = pendingH;
        setStageSize((prev) =>
          prev.width === w && prev.height === h ? prev : { width: w, height: h },
        );
      });
    };
    const rect = node.getBoundingClientRect();
    scheduleSync(rect.width, rect.height);
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    const unobserve = observeResize(node, ([entry]) => {
      if (!entry) return;
      scheduleSync(entry.contentRect.width, entry.contentRect.height);
    });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      node.removeEventListener("wheel", onWheel);
      unobserve();
    };
  };

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- notifies timeline scroll-pin when fullscreen dialog opens or closes
  useEffect(() => {
    if (!fullscreen) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [fullscreen, onFullscreenChange]);

  const activeVariant = manifest.variants[selectedIndex] ?? manifest.variants[0];
  const baselineVariant = manifest.variants.find((v) => v.isBaseline) ?? manifest.variants[0];
  const activeState = manifest.states.find((s) => s.id === stateId) ?? manifest.states[0];
  const hasMultipleVariants = manifest.variants.length > 1;
  const totalLintIssues = manifest.lint.errorCount + manifest.lint.warningCount;

  if (!activeVariant) return null;

  const renderSingleToolbar = (inDialog: boolean) => (
    <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/15 px-3">
      {/* Left side: Collab tools when provided, otherwise quiet title */}
      <div className="flex min-w-0 items-center gap-2">
        {!inDialog && props.toolbarLeftExtra ? (
          props.toolbarLeftExtra
        ) : (
          <span className="truncate text-xs font-medium text-foreground">{manifest.title}</span>
        )}
      </div>

      {/* Right side: all preview & review tools on one single row */}
      <div className="flex items-center gap-1">
        {!inDialog ? props.headerExtra : null}

        {hasMultipleVariants && baselineVariant && activeVariant.id !== baselineVariant.id ? (
          <StudioTooltip text={gt`Compare Base and this version side by side`}>
            <Button
              size="xs"
              variant={splitMode ? "secondary" : "ghost"}
              aria-label={gt`Split Before and After`}
              onClick={() => setSplitMode((v) => !v)}
            >
              <Columns2Icon className="size-3.5" />
            </Button>
          </StudioTooltip>
        ) : null}

        <Menu>
          <StudioTooltip text={gt`Switch preview frame (iPhone, Android, 1080p, 4K)`}>
            <MenuTrigger
              render={<Button size="xs" variant="ghost" aria-label={gt`Switch device frame`} />}
            >
              {device === "iphone" || device === "android" || device === "frameless" ? (
                <SmartphoneIcon className="size-3.5" />
              ) : device === "tablet" ? (
                <TabletIcon className="size-3.5" />
              ) : (
                <MonitorIcon className="size-3.5" />
              )}
            </MenuTrigger>
          </StudioTooltip>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>{gt`Mobile & Tablet`}</MenuGroupLabel>
              <MenuItem onClick={() => setDevice("iphone")}>{gt`iPhone (390×844)`}</MenuItem>
              <MenuItem onClick={() => setDevice("android")}>{gt`Android (412×915)`}</MenuItem>
              <MenuItem onClick={() => setDevice("frameless")}>{gt`No frame (390×844)`}</MenuItem>
              <MenuItem onClick={() => setDevice("tablet")}>{gt`Tablet (768×960)`}</MenuItem>
            </MenuGroup>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>{gt`Desktop & Responsive`}</MenuGroupLabel>
              <MenuItem onClick={() => setDevice("hd720")}>{gt`HD 720p (1280×720)`}</MenuItem>
              <MenuItem
                onClick={() => setDevice("fhd1080")}
              >{gt`Full HD 1080p (1920×1080)`}</MenuItem>
              <MenuItem onClick={() => setDevice("qhd2k")}>{gt`QHD 2K (2560×1440)`}</MenuItem>
              <MenuItem onClick={() => setDevice("uhd4k")}>{gt`UHD 4K (3840×2160)`}</MenuItem>
              <MenuItem onClick={() => setDevice("desktop")}>{gt`Desktop (Fluid)`}</MenuItem>
            </MenuGroup>
          </MenuPopup>
        </Menu>

        <StudioTooltip text={gt`Replay animations and transitions`}>
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`Replay transitions`}
            onClick={() => setReplayTick((t) => t + 1)}
          >
            <RotateCcwIcon className="size-3.5" />
          </Button>
        </StudioTooltip>

        <StudioTooltip text={gt`Show or hide UI quality and layout warnings`}>
          <Button
            size="xs"
            variant={showLint ? "secondary" : "ghost"}
            aria-label={gt`Toggle lint report`}
            onClick={() => setShowLint((prev) => !prev)}
          >
            {totalLintIssues === 0 ? (
              <CheckCircle2Icon className="size-3.5 text-success" />
            ) : (
              <AlertTriangleIcon className="size-3.5 text-warning" />
            )}
          </Button>
        </StudioTooltip>

        {!inDialog ? (
          <StudioTooltip text={gt`Open UI preview in full screen`}>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Expand UI Studio`}
              onClick={() => setFullscreen(true)}
            >
              <Maximize2Icon className="size-3.5" />
            </Button>
          </StudioTooltip>
        ) : null}
      </div>
    </div>
  );

  const renderVariantsRow = (inDialog: boolean) =>
    hasMultipleVariants || manifest.states.length > 1 ? (
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border/60 bg-muted/20 px-3 py-2">
        {/* Left: Versions (Base / V1 / V2) */}
        {hasMultipleVariants ? (
          <div className="inline-flex shrink-0 items-center rounded-md bg-muted/70 p-0.5">
            {manifest.variants.map((variant, idx) => {
              const selected = idx === selectedIndex;
              return (
                <button
                  key={variant.id}
                  type="button"
                  onClick={() => {
                    setSelectedIndex(idx);
                    onActiveVariantChange?.(variant.id);
                  }}
                  className={
                    selected
                      ? "rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs transition-colors"
                      : "rounded-sm px-2 py-0.5 text-2xs text-muted-foreground transition-colors hover:text-foreground"
                  }
                >
                  {inDialog
                    ? variant.label
                    : shortVariantLabel(variant.label, idx, variant.isBaseline, gt`Base`)}
                </button>
              );
            })}
          </div>
        ) : null}

        {/* Right: States (Default / Empty / Error / Break UI) */}
        {manifest.states.length > 1 ? (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
            <span className="shrink-0 text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
              <T>States</T>
            </span>
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {manifest.states.map((state) => {
                const selected = state.id === stateId;
                return (
                  <button
                    key={state.id}
                    type="button"
                    onClick={() => setStateId(state.id)}
                    className={
                      selected
                        ? state.isBreakUi
                          ? "shrink-0 rounded-md bg-destructive/15 px-2 py-0.5 text-2xs font-medium text-destructive ring-1 ring-destructive/40 transition-colors"
                          : "shrink-0 rounded-md bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs ring-1 ring-border/70 transition-colors"
                        : "shrink-0 rounded-md px-2 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                    }
                  >
                    {state.label}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    ) : null;

  const groupedLintIssues = (() => {
    const map = new Map<
      string,
      {
        readonly rule: string;
        readonly severity: "error" | "warning" | "info";
        readonly message: string;
        count: number;
      }
    >();
    for (const issue of manifest.lint.issues) {
      const key = `${issue.rule}\0${issue.message}`;
      const existing = map.get(key);
      if (existing) existing.count += 1;
      else
        map.set(key, {
          rule: issue.rule,
          severity: issue.severity,
          message: issue.message,
          count: 1,
        });
    }
    return [...map.values()];
  })();

  const renderLintDrawer = () =>
    showLint ? (
      <div className="max-h-36 shrink-0 overflow-y-auto border-b border-border bg-muted/20 px-3 py-2 text-xs">
        {groupedLintIssues.length === 0 ? (
          <p className="text-muted-foreground">
            <T>Zero anti-slop or craft issues detected across all variants.</T>
          </p>
        ) : (
          <ul className="space-y-1">
            {groupedLintIssues.slice(0, 12).map((issue) => (
              <li key={`${issue.rule}-${issue.message}`} className="flex items-start gap-2">
                <Badge variant={issue.severity === "error" ? "error" : "warning"}>
                  {issue.rule}
                  {issue.count > 1 ? ` ×${issue.count}` : ""}
                </Badge>
                <span className="text-foreground">{issue.message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    ) : null;

  const isSplit =
    splitMode && baselineVariant !== undefined && activeVariant.id !== baselineVariant.id;

  const renderStage = (width: number, height: number, attachObserver: boolean) => (
    <div
      ref={attachObserver ? observeStage : undefined}
      className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto bg-muted/20 p-3"
    >
      {isSplit && baselineVariant ? (
        <div className="flex items-center justify-center gap-4">
          <div className="flex flex-col items-center gap-1.5">
            <span className="text-2xs font-medium text-muted-foreground">
              {baselineVariant.label}
            </span>
            <ScaledVariantStage
              key={baselineVariant.attachmentId}
              environmentId={props.environmentId}
              variant={baselineVariant}
              inlineHtml={props.inlineHtmlByVariantId?.[baselineVariant.id]}
              device={device}
              theme={theme}
              stateId={stateId}
              fixture={activeState?.fixture}
              diffHighlight={false}
              replayTick={replayTick}
              stageWidth={width}
              stageHeight={height - 24}
              splitColumns={2}
              collabTool={attachObserver ? collabTool : "interact"}
              collabPins={collabPins}
              pendingCollabPin={attachObserver ? pendingCollabPin : null}
              onCollabPinDrop={attachObserver ? onCollabPinDrop : undefined}
              onCollabPinSelect={attachObserver ? onCollabPinSelect : undefined}
            />
          </div>
          <div className="flex flex-col items-center gap-1.5">
            <span className="text-2xs font-medium text-foreground">{activeVariant.label}</span>
            <ScaledVariantStage
              key={activeVariant.attachmentId}
              environmentId={props.environmentId}
              variant={activeVariant}
              inlineHtml={props.inlineHtmlByVariantId?.[activeVariant.id]}
              device={device}
              theme={theme}
              stateId={stateId}
              fixture={activeState?.fixture}
              diffHighlight={diffHighlight}
              replayTick={replayTick}
              stageWidth={width}
              stageHeight={height - 24}
              splitColumns={2}
              collabTool={attachObserver ? collabTool : "interact"}
              collabPins={collabPins}
              pendingCollabPin={attachObserver ? pendingCollabPin : null}
              onCollabPinDrop={attachObserver ? onCollabPinDrop : undefined}
              onCollabPinSelect={attachObserver ? onCollabPinSelect : undefined}
            />
          </div>
        </div>
      ) : (
        <ScaledVariantStage
          key={activeVariant.attachmentId}
          environmentId={props.environmentId}
          variant={activeVariant}
          inlineHtml={props.inlineHtmlByVariantId?.[activeVariant.id]}
          device={device}
          theme={theme}
          stateId={stateId}
          fixture={activeState?.fixture}
          diffHighlight={diffHighlight}
          replayTick={replayTick}
          stageWidth={width}
          stageHeight={height}
          splitColumns={1}
          collabTool={attachObserver ? collabTool : "interact"}
          collabPins={collabPins}
          pendingCollabPin={attachObserver ? pendingCollabPin : null}
          onCollabPinDrop={attachObserver ? onCollabPinDrop : undefined}
          onCollabPinSelect={attachObserver ? onCollabPinSelect : undefined}
        />
      )}
    </div>
  );

  const activeSpec = DEVICE_SPECS[device];
  const activeScalePct =
    activeSpec.screenW !== null
      ? Math.round(
          Math.min(
            1,
            Math.max(180, stageSize.width - 48) / (activeSpec.screenW + activeSpec.bezelPx * 2),
            Math.max(220, stageSize.height - 40) / (activeSpec.screenH + activeSpec.bezelPx * 2),
          ) * 100,
        )
      : 100;

  const deviceLabel =
    device === "iphone"
      ? gt`iPhone`
      : device === "android"
        ? gt`Android`
        : device === "frameless"
          ? gt`Clean`
          : device === "tablet"
            ? gt`Tablet`
            : device === "hd720"
              ? "720p"
              : device === "fhd1080"
                ? "1080p"
                : device === "qhd2k"
                  ? "2K"
                  : device === "uhd4k"
                    ? "4K"
                    : gt`Desktop`;

  return (
    <>
      <div
        className={
          isPanel
            ? "flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background"
            : "flex h-[560px] w-full min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xs"
        }
      >
        {renderSingleToolbar(false)}
        {renderVariantsRow(false)}
        {renderLintDrawer()}
        {renderStage(stageSize.width, stageSize.height, true)}
        {/* Quiet 1-line footer showing active variant thesis */}
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-t border-border bg-background px-3 text-2xs text-muted-foreground">
          <span className="min-w-0 truncate">{activeVariant.label}</span>
          <span className="shrink-0 font-mono">
            {deviceLabel}
            {activeSpec.screenW !== null ? ` · ${activeSpec.screenW}×${activeSpec.screenH}` : ""}
            {activeScalePct < 100 ? ` · ${activeScalePct}%` : ""} · {theme}
          </span>
        </div>
      </div>

      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogPopup variant="media" showCloseButton={false} className="w-[94vw] max-w-[1440px]">
          <div className="flex h-[88vh] w-full flex-col overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-2xl">
            <div className="flex shrink-0 items-center justify-between border-b border-border bg-background px-4 py-2">
              <div className="flex items-center gap-2">
                <Badge variant="outline">{gt`UI Studio`}</Badge>
                <span className="text-sm font-semibold">{manifest.title}</span>
                <Badge variant="secondary">r{manifest.revision}</Badge>
              </div>
              <DialogClose render={<Button size="xs" variant="ghost" aria-label={gt`Close`} />}>
                <XIcon className="size-4" />
              </DialogClose>
            </div>
            {renderSingleToolbar(true)}
            {renderVariantsRow(true)}
            {renderLintDrawer()}
            <div className="flex min-h-0 flex-1 flex-col">{renderStage(1280, 740, false)}</div>
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}
