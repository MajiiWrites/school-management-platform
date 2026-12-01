// Urdu brand wordmark (rebrand 2026-11-30): آسان تعلیم in Noto Nastaliq Urdu.
// Two-tone lockup: آسان in brand green, تعلیم in amber. Nastaliq needs a
// tall line box — .brand-urdu (index.css) sets line-height 2.1 so the
// ascenders and descenders never clip, even in a single-line navbar.
// With `mark`, the Logo 1 icon (book + cap, /icon-192.png) sits beside the
// wordmark — used in the navbar and sidebar. The icon files are uploaded
// to GitHub via the website: binary files cannot go through snapshot pushes.
export function Brand({
  size = 'md',
  className = '',
  mark = false,
}: {
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  mark?: boolean;
}) {
  const text = { sm: 'text-xl', md: 'text-2xl', lg: 'text-5xl' }[size];
  const markSize = { sm: 'h-9 w-9', md: 'h-11 w-11', lg: 'h-14 w-14' }[size];
  const wordmark = (
    <span dir="rtl" lang="ur" className={`brand-urdu ${text} font-semibold ${className}`}>
      <span className="text-brand-900">آسان</span> <span className="text-amber-500">تعلیم</span>
    </span>
  );
  if (!mark) return wordmark;
  return (
    <span className="inline-flex items-center gap-2">
      <img src="/icon-192.png" alt="" aria-hidden="true" className={`${markSize} shrink-0 rounded-[10px]`} />
      {wordmark}
    </span>
  );
}
