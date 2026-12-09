import React from "react";
export type Figure = { id: string; title: string; url: string; previewUrl: string; sourceUrl: string; citedRanks: number[] };

export function CitationGallery({ images }: { images: Figure[] }) {
  return <>{images.map(image => <figure key={image.id} className="card source">
    <figcaption>{image.citedRanks.map(rank => `[${rank}]`).join(" ")} {image.title}</figcaption>
    <details>
      <summary aria-label={`${image.title}を拡大表示`}>
        {/* Static, locally converted assets; no runtime image optimization. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={image.previewUrl} alt={image.title} loading="lazy" style={{width:"100%",height:"auto"}} onError={event => { event.currentTarget.hidden = true; }} />
        画像を拡大する
      </summary>
      <p className="muted">画像内を縦横にスクロールしてご確認ください。</p>
      <div style={{overflow:"auto",maxHeight:"70vh",border:"1px solid #d8e3dc"}} tabIndex={0} role="region" aria-label={`${image.title}の拡大画像`}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={image.url} alt={`${image.title}（拡大）`} loading="lazy" style={{display:"block",width:"auto",height:"auto",maxWidth:"none"}} onError={event => { event.currentTarget.hidden = true; }} />
      </div>
    </details>
    <p><a href={image.url} target="_blank" rel="noopener noreferrer">画像を別画面で開く</a> · <a href={image.sourceUrl} target="_blank" rel="noopener noreferrer">公式出典</a></p>
  </figure>)}</>;
}
