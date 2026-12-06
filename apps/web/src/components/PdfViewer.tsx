import { useObjectUrl } from "../lib/use-object-url";

export function PdfViewer({ bytes, title }: { bytes: Uint8Array; title: string }) {
  const url = useObjectUrl(bytes, "application/pdf");
  if (!url) return null;
  // Open fitted to the frame's width without the page-thumbnail sidebar (PDF open parameters).
  return <iframe title={title} src={`${url}#navpanes=0&view=FitH`} className="h-full w-full border-0" />;
}
