// Urdu brand wordmark (rebrand 2026-11-30): آسان تعلیم in Noto Nastaliq Urdu.
// Two-tone lockup: آسان in brand green, تعلیم in amber. Nastaliq needs a
// tall line box — .brand-urdu (index.css) sets line-height 2.1 so the
// ascenders and descenders never clip, even in a single-line navbar.
export function Brand({
  size = 'md',
  className = '',
}: {
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const text = { sm: 'text-xl', md: 'text-2xl', lg: 'text-5xl' }[size];
  return (
    <span dir="rtl" lang="ur" className={`brand-urdu ${text} font-semibold ${className}`}>
      <span className="text-brand-900">آسان</span> <span className="text-amber-500">تعلیم</span>
    </span>
  );
}
