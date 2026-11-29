import fs from "node:fs";
import { deflateSync } from "node:zlib";
const crc32 = buf => { let crc=0xffffffff; for(const b of buf){crc^=b; for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}return (crc^0xffffffff)>>>0; };
function chunk(type,data){const name=Buffer.from(type),len=Buffer.alloc(4),crc=Buffer.alloc(4);len.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([name,data])));return Buffer.concat([len,name,data,crc]);}
const size=32, header=Buffer.alloc(13);header.writeUInt32BE(size,0);header.writeUInt32BE(size,4);header[8]=8;header[9]=6;
const rows=Buffer.alloc(size*(1+size*4));for(let y=0;y<size;y++)for(let x=0;x<size;x++){const i=y*(1+size*4)+1+x*4;const line=(x>=7&&x<=24&&(y===10||y===11||y===20||y===21));rows.set(line?[164,185,226,255]:[30,34,43,255],i);}
const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk("IHDR",header),chunk("IDAT",deflateSync(rows)),chunk("IEND",Buffer.alloc(0))]);const ico=Buffer.alloc(22);ico.writeUInt16LE(1,2);ico.writeUInt16LE(1,4);ico[6]=size;ico[7]=size;ico.writeUInt16LE(1,10);ico.writeUInt16LE(32,12);ico.writeUInt32LE(png.length,14);ico.writeUInt32LE(22,18);
fs.mkdirSync(new URL("./src-tauri/icons/",import.meta.url),{recursive:true});fs.writeFileSync(new URL("./src-tauri/icons/icon.png",import.meta.url),png);fs.writeFileSync(new URL("./src-tauri/icons/icon.ico",import.meta.url),Buffer.concat([ico,png]));
