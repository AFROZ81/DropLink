export function DropLinkBrand() {
  return <a className="dl-brand" href="#" aria-label="DropLink home">
    <svg className="dl-brand__mark" viewBox="0 0 48 48" role="img" aria-label="Interconnected links">
      <defs><linearGradient id="dl-brand-gradient" x1="0" y1="0" x2="1" y2="1"><stop stopColor="#7959E8"/><stop offset="1" stopColor="#14B8A6"/></linearGradient></defs>
      <path d="M19.2 29.8 15.7 33.3a7 7 0 0 1-9.9-9.9l8.5-8.5a7 7 0 0 1 9.9 0" fill="none" stroke="url(#dl-brand-gradient)" strokeWidth="5" strokeLinecap="round"/>
      <path d="m28.8 18.2 3.5-3.5a7 7 0 0 1 9.9 9.9l-8.5 8.5a7 7 0 0 1-9.9 0M17.5 30.5l13-13" fill="none" stroke="url(#dl-brand-gradient)" strokeWidth="5" strokeLinecap="round"/>
    </svg><h1 className="dl-brand__wordmark">DropLink</h1>
  </a>;
}
