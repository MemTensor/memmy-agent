"use client";

import { useRef, useState } from "react";
import { Play } from "lucide-react";
import { useDocsUiLocale } from "@/components/docs/docs-ui-locale";
import styles from "./TeachModeVideo.module.css";

const chapters = [
  { start: 20.5, time: "0:20", cn: "录制示范", en: "Record a demo" },
  { start: 45.92, time: "0:46", cn: "查看技能", en: "Review the skill" },
  { start: 55, time: "0:55", cn: "换一单试试", en: "Try a new order" },
];

export function TeachModeVideo() {
  const lang = useDocsUiLocale();
  const media = `/docs-examples/teach-mode/${lang}`;
  const player = useRef<HTMLVideoElement>(null);
  const [started, setStarted] = useState(false);
  const [current, setCurrent] = useState(-1);
  const label = lang === "cn" ? "观看 Teach Mode 演示" : "Watch the Teach Mode demo";
  function play(start: number) {
    const v = player.current;
    if (!v) return;
    setStarted(true);
    v.currentTime = start;
    void v.play().catch(() => {
      v.controls = true;
    });
  }
  return (
    <figure className={`not-prose ${styles.film}`}>
      <div className={styles.frame}>
        <video
          ref={player}
          width="1920"
          height="1080"
          playsInline
          preload="metadata"
          aria-label={label}
          controls={started}
          poster={`${media}.png`}
          src={`${media}.mp4`}
          onTimeUpdate={(event) => {
            const seconds = event.currentTarget.currentTime;
            setCurrent(chapters.filter((c) => c.start <= seconds).length - 1);
          }}
          onEnded={() => {
            setStarted(false);
            setCurrent(-1);
            player.current?.load();
          }}
        >
          <a href={`${media}.mp4`}>{label}</a>
        </video>
        {!started && (
          <button className={styles.cover} type="button" aria-label={label} onClick={() => play(0)}>
            <span>
              <Play size={13} fill="currentColor" /> 1:24
            </span>
          </button>
        )}
      </div>
      <div
        className={styles.chapters}
        role="group"
        aria-label={lang === "cn" ? "视频章节" : "Video chapters"}
      >
        {chapters.map((c, index) => (
          <button
            key={c.start}
            type="button"
            aria-current={started && current === index ? "true" : undefined}
            onClick={() => play(c.start)}
          >
            <span>{c.time}</span>
            {c[lang]}
          </button>
        ))}
      </div>
    </figure>
  );
}
