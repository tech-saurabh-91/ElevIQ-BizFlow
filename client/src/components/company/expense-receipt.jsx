import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Camera, Download, Eye, FileText, Paperclip, X } from 'lucide-react';

import api, { apiError } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/utils/cn';

/**
 * The bill of an expense claim: a photo (taken with the phone camera or
 * picked from the gallery) or a PDF. Photos are shrunk in the browser first
 * so they upload fast on a field connection and stay small in the database.
 */

const MAX_SIDE = 1600;
const MAX_BYTES = 4 * 1024 * 1024;

/** Resize a photo to at most 1600px and re-encode it as JPEG. */
const shrinkPhoto = (file) =>
  new Promise((resolve) => {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return resolve(file);
    const url = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob(
        (blob) => {
          if (!blob || blob.size >= file.size) return resolve(file);
          resolve(new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }));
        },
        'image/jpeg',
        0.75
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
    img.src = url;
  });

/** The bill, fetched with the user's sign-in and shown inside the app. */
function ReceiptViewer({ id, name, onClose }) {
  const [file, setFile] = useState(null); // { url, type }
  const [error, setError] = useState('');
  useEffect(() => {
    let url = '';
    api
      .get(`/v1/field-force/expenses/receipts/${id}`, { responseType: 'blob' })
      .then((res) => {
        url = URL.createObjectURL(res.data);
        setFile({ url, type: res.data.type || '' });
      })
      .catch((err) => setError(apiError(err).message || 'Could not open the bill'));
    return () => url && URL.revokeObjectURL(url);
  }, [id]);
  const isPdf = file?.type === 'application/pdf';
  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={name || 'Bill'}
      footer={
        <>
          {file && (
            <a href={file.url} download={name || (isPdf ? 'bill.pdf' : 'bill.jpg')} className="inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-accent">
              <Download className="h-4 w-4" /> Download
            </a>
          )}
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      {error ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : !file ? (
        <Skeleton className="h-80 w-full" />
      ) : isPdf ? (
        <iframe src={file.url} title={name || 'Bill'} className="h-[70vh] w-full rounded-md border" />
      ) : (
        <img src={file.url} alt={name || 'Bill'} className="mx-auto max-h-[70vh] rounded-md border object-contain" />
      )}
    </Dialog>
  );
}

/** "View bill" for a claim: a stored file, or the link older claims carry. */
export function ReceiptButton({ expense, size = 'sm', className, label = 'View bill' }) {
  const [open, setOpen] = useState(false);
  const id = expense?.receiptFile?.id || expense?.receiptFile;
  if (id) {
    return (
      <>
        <Button type="button" variant="outline" size={size} className={className} onClick={() => setOpen(true)}>
          <Eye className="h-4 w-4" /> {label}
        </Button>
        {open && <ReceiptViewer id={id} name={expense.receiptName} onClose={() => setOpen(false)} />}
      </>
    );
  }
  if (expense?.receiptUrl) {
    return (
      <a
        href={expense.receiptUrl}
        target="_blank"
        rel="noreferrer"
        className={cn('inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-accent', className)}
      >
        <Eye className="h-4 w-4" /> {label}
      </a>
    );
  }
  return null;
}

/**
 * Attach the bill. `value` is `{ id, name, mime }` or null; `onChange` gets
 * the uploaded file's details (or null when removed).
 */
export function ReceiptPicker({ value, onChange, className }) {
  const cameraRef = useRef(null);
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);

  const pick = async (e) => {
    const chosen = e.target.files?.[0];
    e.target.value = '';
    if (!chosen) return;
    setBusy(true);
    try {
      const file = await shrinkPhoto(chosen);
      if (file.size > MAX_BYTES) {
        toast.error('That file is over 4 MB. Take a photo of the bill, or attach a smaller PDF.');
        return;
      }
      const form = new FormData();
      form.append('file', file);
      const res = await api.post('/v1/field-force/expenses/receipts', form, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 120_000,
      });
      onChange(res.data?.data || null);
    } catch (err) {
      toast.error(apiError(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={cn('space-y-2', className)}>
      {/* Phone camera straight away, or any photo / PDF from the device. */}
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={pick} />
      <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" className="hidden" onChange={pick} />
      {value?.id ? (
        <div className="flex items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm">
          {value.mime === 'application/pdf' ? <FileText className="h-4 w-4 shrink-0" /> : <Paperclip className="h-4 w-4 shrink-0" />}
          <span className="min-w-0 flex-1 truncate">{value.name || 'Bill attached'}</span>
          <ReceiptButton expense={{ receiptFile: value.id, receiptName: value.name }} label="View" className="h-8 border-0" />
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange(null)} aria-label="Remove the bill">
            <X className="h-4 w-4" />
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => cameraRef.current?.click()} loading={busy}>
            <Camera className="h-4 w-4" /> Take photo of bill
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()} disabled={busy}>
            <Paperclip className="h-4 w-4" /> Attach photo / PDF
          </Button>
        </div>
      )}
    </div>
  );
}
