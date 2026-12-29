import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Camera, Upload, X } from 'lucide-react';

interface Props {
  onScan: (data: string) => void;
  onError: (msg: string) => void;
}

export function QrScannerView({ onScan, onError }: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number>(0);
  const sessionRef = useRef<number>(0);
  const [active, setActive] = useState(false);

  const stopCamera = () => {
    sessionRef.current += 1;
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setActive(false);
  };

  useEffect(() => () => stopCamera(), []);

  const startCamera = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      onError('Camera access is unavailable in this browser. Upload a QR image or paste the pairing code.');
      return;
    }
    stopCamera();
    const session = sessionRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
      if (sessionRef.current !== session) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      setActive(true);
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        await video.play();
        if (sessionRef.current !== session) {
          return;
        }
      }
      const tick = () => {
        if (sessionRef.current !== session) return;
        const v = videoRef.current;
        const c = canvasRef.current;
        if (v && c && v.readyState === v.HAVE_ENOUGH_DATA) {
          c.width = v.videoWidth;
          c.height = v.videoHeight;
          const ctx = c.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(v, 0, 0, c.width, c.height);
            const img = ctx.getImageData(0, 0, c.width, c.height);
            const decoded = jsQR(img.data, img.width, img.height);
            if (decoded?.data) {
              stopCamera();
              onScan(decoded.data);
              return;
            }
          }
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch (err) {
      if (sessionRef.current !== session) return;
      stopCamera();
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        onError('Camera permission denied. Allow camera access or import a QR image instead.');
      } else if (name === 'NotFoundError') {
        onError('No camera found on this device. Import a QR image instead.');
      } else {
        onError('Could not start the camera. Import a QR image instead.');
      }
    }
  };

  const handleImageImport = async (file: File) => {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.drawImage(bitmap, 0, 0);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = jsQR(img.data, img.width, img.height);
      if (decoded?.data) {
        onScan(decoded.data);
      } else {
        onError('No readable QR code found in the selected image.');
      }
    } catch {
      onError('Failed to decode the selected image.');
    } finally {
      bitmap?.close();
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="row-actions">
        {!active ? (
          <button type="button" className="btn btn-primary" onClick={startCamera}>
            <Camera size={16} /> Start Camera Scan
          </button>
        ) : (
          <button type="button" className="btn btn-danger" onClick={stopCamera}>
            <X size={16} /> Stop Camera
          </button>
        )}
        <label className="btn" style={{ cursor: 'pointer' }}>
          <Upload size={16} /> Import QR Image
          <input
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImageImport(f);
              e.target.value = '';
            }}
          />
        </label>
      </div>
      <video
        ref={videoRef}
        muted
        playsInline
        style={{
          display: active ? 'block' : 'none',
          width: '100%',
          maxHeight: 260,
          borderRadius: 16,
          background: '#000',
          objectFit: 'cover',
        }}
      />
      <canvas ref={canvasRef} hidden />
    </div>
  );
}
