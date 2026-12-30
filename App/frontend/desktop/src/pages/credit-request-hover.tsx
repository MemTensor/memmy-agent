import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import styles from "./credits-usage-ledger.module.css";

export function CreditRequestHover({ content }: { content: string }) {
  const id=useId();
  const trigger=useRef<HTMLSpanElement>(null), panel=useRef<HTMLDivElement>(null);
  const timer=useRef<ReturnType<typeof setTimeout>|null>(null);
  const [open,setOpen]=useState(false);
  const [position,setPosition]=useState({left:0,top:0});
  function cancelHide(){if(timer.current!==null){clearTimeout(timer.current);timer.current=null;}}
  function show(){cancelHide();setOpen(true);}
  function hideSoon(){cancelHide();timer.current=setTimeout(()=>setOpen(false),180);}
  useEffect(()=>()=>cancelHide(),[]);
  useLayoutEffect(()=>{
    if(!open || !trigger.current || !panel.current) return;
    const rect=trigger.current.getBoundingClientRect(), box=panel.current.getBoundingClientRect();
    const left=Math.max(12,Math.min(rect.left,window.innerWidth-box.width-12));
    const below=rect.bottom+6;
    const top=below+box.height<=window.innerHeight-12 ? below : Math.max(12,rect.top-box.height-6);
    setPosition({left,top});
  },[open,content]);
  useEffect(()=>{
    if(!open) return;
    const contains=(target:EventTarget|null)=>target instanceof Node && (trigger.current?.contains(target)||panel.current?.contains(target));
    const outside=(event:PointerEvent)=>{if(!contains(event.target)) setOpen(false);};
    const scroll=(event:Event)=>{if(!(event.target instanceof Node && panel.current?.contains(event.target))) setOpen(false);};
    const escape=(event:KeyboardEvent)=>{if(event.key==="Escape") setOpen(false);};
    const resize=()=>setOpen(false);
    window.addEventListener("pointerdown",outside);window.addEventListener("scroll",scroll,true);window.addEventListener("keydown",escape);window.addEventListener("resize",resize);
    return ()=>{window.removeEventListener("pointerdown",outside);window.removeEventListener("scroll",scroll,true);window.removeEventListener("keydown",escape);window.removeEventListener("resize",resize);};
  },[open]);
  return <>
    <span ref={trigger} tabIndex={0} aria-describedby={open ? id : undefined} className={styles.requestText}
      onMouseEnter={show} onMouseLeave={hideSoon} onFocus={show} onBlur={hideSoon}>{content}</span>
    {open && createPortal(<div ref={panel} id={id} role="tooltip" className={styles.requestPopover}
      style={position} onMouseEnter={cancelHide} onMouseLeave={hideSoon}>
      {content}
    </div>,document.body)}
  </>;
}
