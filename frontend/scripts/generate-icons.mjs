import { deflateSync } from "node:zlib";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const output = fileURLToPath(new URL("../public/icons/", import.meta.url));
await mkdir(output, { recursive: true });

function png(size, maskable) {
  const pixels = Buffer.alloc(size * size * 4);
  const bg = [247, 245, 255, 255];
  for (let i = 0; i < pixels.length; i += 4) pixels.set(bg, i);
  const scale = size / 512;
  const stroke = (maskable ? 29 : 37) * scale;
  const segments = [
    { color: [121,89,232], x1: 145*scale,y1: 305*scale,x2: 105*scale,y2: 265*scale },
    { color: [121,89,232], x1: 105*scale,y1: 265*scale,x2: 220*scale,y2: 150*scale },
    { color: [20,184,166], x1: 367*scale,y1: 207*scale,x2: 407*scale,y2: 247*scale },
    { color: [20,184,166], x1: 407*scale,y1: 247*scale,x2: 292*scale,y2: 362*scale },
    { color: [20,184,166], x1: 195*scale,y1: 310*scale,x2: 317*scale,y2: 188*scale },
  ];
  for (const line of segments) {
    const minX=Math.max(0,Math.floor(Math.min(line.x1,line.x2)-stroke)), maxX=Math.min(size-1,Math.ceil(Math.max(line.x1,line.x2)+stroke));
    const minY=Math.max(0,Math.floor(Math.min(line.y1,line.y2)-stroke)), maxY=Math.min(size-1,Math.ceil(Math.max(line.y1,line.y2)+stroke));
    const dx=line.x2-line.x1,dy=line.y2-line.y1,len=dx*dx+dy*dy;
    for(let y=minY;y<=maxY;y++) for(let x=minX;x<=maxX;x++) {
      const t=Math.max(0,Math.min(1,((x-line.x1)*dx+(y-line.y1)*dy)/len));
      if(Math.hypot(x-(line.x1+t*dx),y-(line.y1+t*dy))<=stroke) {
        const i=(y*size+x)*4; pixels[i]=line.color[0];pixels[i+1]=line.color[1];pixels[i+2]=line.color[2];pixels[i+3]=255;
      }
    }
  }
  const rows=Buffer.alloc(size*(size*4+1)); for(let y=0;y<size;y++) pixels.copy(rows,y*(size*4+1)+1,y*size*4,(y+1)*size*4);
  function chunk(type,data) { const name=Buffer.from(type); const body=Buffer.concat([name,data]); const out=Buffer.alloc(body.length+8); out.writeUInt32BE(data.length,0);body.copy(out,4);out.writeUInt32BE(crc32(body),body.length+4);return out; }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk("IHDR",header(size)),chunk("IDAT",deflateSync(rows)),chunk("IEND",Buffer.alloc(0))]);
}
function header(n){const b=Buffer.alloc(13);b.writeUInt32BE(n,0);b.writeUInt32BE(n,4);b[8]=8;b[9]=6;return b;}
function crc32(buf){let c=0xffffffff;for(const v of buf){c^=v;for(let k=0;k<8;k++)c=(c>>>1)^((c&1)?0xedb88320:0);}return (c^0xffffffff)>>>0;}
for(const [name,size,mask] of [["droplink-192.png",192,false],["droplink-512.png",512,false],["droplink-maskable-512.png",512,true]]) await writeFile(join(output,name),png(size,mask));
