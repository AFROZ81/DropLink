import { useEffect, useState } from "react";

export function NetworkHint() {
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);
  return <p role="status" aria-live="polite" className={`dl-network-hint ${online ? "dl-network-hint--online" : "dl-network-hint--offline"}`}>
    <span aria-hidden="true" />{online ? "Browser reports online. Service and peer availability are checked separately." : "Browser reports offline. Service and peer availability are unknown until checked."}
  </p>;
}
