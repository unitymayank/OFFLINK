import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';

interface Props {
  value: string;
  size?: number;
}

export function QrCodeView({ value, size = 216 }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [overflow, setOverflow] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !value) {
      setOverflow(false);
      return;
    }
    let cancelled = false;
    setOverflow(false);
    QRCode.toCanvas(canvas, value, {
      width: size,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0F172A', light: '#FFFFFF' },
    }).catch(() => {
      if (!cancelled) setOverflow(true);
    });
    return () => {
      cancelled = true;
    };
  }, [value, size]);

  if (overflow) {
    return (
      <div
        role="alert"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: size + 24,
          minHeight: size + 24,
          padding: 16,
          borderRadius: 16,
          background: '#F8FAFC',
          border: '0.5px solid rgba(15,23,42,0.12)',
          color: '#475569',
          fontSize: 13,
          textAlign: 'center',
          lineHeight: 1.4,
        }}
      >
        Payload is too large for a single QR code. Use Copy Connection Info instead.
      </div>
    );
  }

  return (
    <div
      style={{
        display: 'inline-flex',
        padding: 12,
        borderRadius: 16,
        background: '#FFFFFF',
        border: '0.5px solid rgba(15,23,42,0.12)',
      }}
    >
      <canvas ref={canvasRef} width={size} height={size} aria-label="DropLink pairing QR code" />
    </div>
  );
}
