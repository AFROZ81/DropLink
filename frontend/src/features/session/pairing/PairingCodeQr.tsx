import { QRCodeSVG } from "qrcode.react";
import { createPairingUrl, isLoopbackOrigin } from "./pairingUrl";

export function PairingCodeQr({ code }: { code: string }) {
  const value = createPairingUrl(window.location.origin, window.location.pathname, code);
  if (!value) return null;
  const loopback = isLoopbackOrigin(window.location.hostname);
  return <div className="dl-pairing-qr">
    <p id="pairing-qr-instruction">Scan with your other device&apos;s camera, then select Join session.</p>
    <QRCodeSVG value={value} size={192} marginSize={4} level="M" title="DropLink pairing code QR" aria-labelledby="pairing-qr-instruction" />
    {loopback ? <p className="dl-pairing-qr__hint">This local development address is limited to this device. Another physical device cannot reach it.</p> : null}
  </div>;
}
