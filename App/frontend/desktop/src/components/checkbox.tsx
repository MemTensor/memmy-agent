import { forwardRef, type InputHTMLAttributes } from "react";

/** Square checkbox with the shared green fill and white check. */
export const Checkbox = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "role">>(
  function Checkbox({ className, ...props }, ref) {
    return <input {...props} ref={ref} type="checkbox" className={["memmy-checkbox", className].filter(Boolean).join(" ")} />;
  }
);
