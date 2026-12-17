"use client";

import { useRef, useState, type PointerEvent } from "react";
import { RotateCcw, ArrowDown, Square, Trash2, Menu } from "lucide-react";
import type { StaticImageData } from "next/image";
import { ProductScreenshot } from "@/components/docs/ProductScreenshot";
import { useDocsUiLocale } from "@/components/docs/docs-ui-locale";
import permissions from "./teach-mode-permissions.json";
import "@/components/docs/product-guide.css";
import "./teach-mode-guide.css";

export function TeachModePermissions() {
  const lang = useDocsUiLocale();
  const [os, setOS] = useState<"mac" | "win">("mac");
  const mac = os === "mac";
  const cn = lang === "cn";
  const title = cn ? "首次录制的权限弹窗示例" : "Sample recording permissions dialog";
  const markup =
    '<!DOCTYPE html><html lang="' +
    (cn ? "zh-CN" : "en") +
    '"><head><meta charset="utf-8"><style>' +
    permissions.css +
    "</style></head><body inert>" +
    permissions[lang][os] +
    "</body></html>";
  return (
    <section className="not-prose product-guide" aria-label={title}>
      <div className="product-guide-toolbar">
        <div className="product-guide-tabs">
          <button type="button" aria-pressed={mac} onClick={() => setOS("mac")}>
            macOS
          </button>
          <button type="button" aria-pressed={!mac} onClick={() => setOS("win")}>
            Windows
          </button>
        </div>
      </div>
      <iframe
        loading="lazy"
        sandbox=""
        className="tm-permissions"
        tabIndex={-1}
        title={title}
        srcDoc={markup}
        height={mac ? 370 : 278}
      />
      <p className="product-guide-caption">
        {cn
          ? "弹窗示例。请在 Memmy 桌面端完成设置。"
          : "Example only. Change permissions in the desktop app."}
      </p>
    </section>
  );
}

type Point = { x: number; y: number };
export function TeachModeControls({ src, alt }: { src: StaticImageData; alt: string }) {
  const cn = useDocsUiLocale() === "cn";
  const [mode, setMode] = useState<"bar" | "ask" | "saved" | "discarded">("bar");
  const [position, setPosition] = useState<Point | null>(null);
  const pointer = useRef<Point | null>(null);
  const screen = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const active = mode === "bar" || mode === "ask";
  const stop = cn ? "录制完成" : "Finish recording";
  const discard = cn ? "丢弃录制" : "Discard recording";
  const drag = cn ? "拖动悬浮条" : "Move the bar";
  const reset = () => {
    setMode("bar");
    setPosition(null);
  };
  function move(x: number, y: number) {
    const box = screen.current!.getBoundingClientRect();
    setPosition({ x: ((x - box.left) / box.width) * 100, y: ((y - box.top) / box.height) * 100 });
  }
  function startDrag(e: PointerEvent<HTMLButtonElement>) {
    if (e.button !== 0) return;
    const b = bar.current!.getBoundingClientRect();
    pointer.current = { x: e.clientX - b.left, y: e.clientY - b.top };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  const status = {
    bar: cn
      ? "可以试试停止、丢弃或拖动悬浮条。这里不会录制你的电脑。"
      : "Try the controls or drag the bar. This demo never records your computer.",
    ask: cn
      ? "误点了垃圾桶？选「继续录制」就能接着演示。"
      : "Clicked the trash icon by mistake? Choose Keep recording.",
    saved: cn
      ? "演示已结束，红框和悬浮条已消失。在桌面端完成录制后，回到原对话查看技能。"
      : "Demo finished. In the desktop app, return to the original chat to review the skill.",
    discarded: cn
      ? "示例录制已丢弃。点击「重置」可以再试一次。"
      : "Sample discarded. Select Reset to try again.",
  };
  return (
    <section
      className="not-prose product-guide tm-guide"
      aria-label={cn ? "录制时的屏幕示例" : "Screen during recording"}
    >
      <div className="product-guide-toolbar">
        <span className="tm-try">{cn ? "试用录制悬浮条" : "Try the recording bar"}</span>
        <button type="button" className="product-guide-reset" onClick={reset}>
          <RotateCcw size={14} />
          {cn ? "重置" : "Reset"}
        </button>
      </div>
      <div
        ref={screen}
        className="tm-native"
        data-recording={active}
        onKeyDown={(e) => {
          if (e.key === "Escape" && mode === "ask") setMode("bar");
        }}
      >
        <div className="tm-scene" inert={mode === "ask"}>
          <ProductScreenshot src={src} alt={alt} eager />
        </div>
        {mode === "bar" && (
          <div
            ref={bar}
            className="bar"
            style={
              position
                ? {
                    left: "clamp(6px," + position.x + "%,100% - var(--bar-w) - 6px)",
                    top: "clamp(6px," + position.y + "%,100% - var(--bar-h) - 6px)",
                    bottom: "auto",
                  }
                : undefined
            }
          >
            {!position && (
              <span className="tm-pointer">
                {cn ? "录制悬浮条" : "Recording bar"}
                <ArrowDown size={21} strokeWidth={2.5} />
              </span>
            )}
            <button
              type="button"
              className="end"
              title={stop}
              aria-label={stop}
              onClick={() => setMode("saved")}
            >
              <span className="stop" />
              <span className="time">0:01</span>
            </button>
            <button
              type="button"
              className="discard"
              title={discard}
              aria-label={discard}
              onClick={() => setMode("ask")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 10v7M14 10v7" />
              </svg>
            </button>
            <button
              type="button"
              className="handle"
              title={drag}
              aria-label={drag}
              onPointerDown={startDrag}
              onPointerMove={(e) => {
                if (pointer.current && e.currentTarget.hasPointerCapture(e.pointerId))
                  move(e.clientX - pointer.current.x, e.clientY - pointer.current.y);
              }}
              onLostPointerCapture={() => {
                pointer.current = null;
              }}
              onKeyDown={(e) => {
                const offsets: Record<string, number[]> = {
                  ArrowLeft: [-12, 0],
                  ArrowRight: [12, 0],
                  ArrowUp: [0, -12],
                  ArrowDown: [0, 12],
                };
                const shift = offsets[e.key];
                if (!shift) return;
                e.preventDefault();
                const r = bar.current!.getBoundingClientRect();
                move(r.left + shift[0], r.top + shift[1]);
              }}
            >
              <svg viewBox="0 0 12 16" aria-hidden="true">
                <path d="M2 4h8M2 8h8M2 12h8" />
              </svg>
            </button>
          </div>
        )}
        {mode === "ask" && (
          <div className="tm-veil">
            <div className="confirm" role="group" aria-label={cn ? "确认丢弃" : "Confirm discard"}>
              <strong>{cn ? "确定要丢弃这段录制吗？" : "Discard this recording?"}</strong>
              <p>
                {cn
                  ? "录到的内容会被删除，无法恢复。"
                  : "The captured content will be deleted. This can't be undone."}
              </p>
              <div className="actions">
                <button className="keep" autoFocus type="button" onClick={() => setMode("bar")}>
                  {cn ? "继续录制" : "Keep recording"}
                </button>
                <button className="drop" type="button" onClick={() => setMode("discarded")}>
                  {discard}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      {active && (
        <div className="tm-key">
          <span>
            <Square className="tm-stop-icon" fill="currentColor" />
            {cn ? "停止并保存" : "Finish and save"}
          </span>
          <span>
            <Trash2 />
            {discard}
          </span>
          <span>
            <Menu />
            {cn ? "按住拖动" : "Drag to move"}
          </span>
        </div>
      )}
      <p className="product-guide-caption" role="status">
        {status[mode]}
      </p>
    </section>
  );
}
