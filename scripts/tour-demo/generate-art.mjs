#!/usr/bin/env node
// Generates high-craft cinema posters, 16:9 backdrops, 1:1 album sleeves, and cast portraits
// for all Tour Demo catalog entries that don't already have bespoke AI artwork.
// Idempotent: skips existing files unless --force is passed.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { MOVIES, SHOWS, ALBUMS, PEOPLE } from './catalog.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARTWORK_DIR = path.join(__dirname, 'assets', 'artwork');
const GENERATED_DIR = path.join(__dirname, 'assets', 'generated');
fs.mkdirSync(GENERATED_DIR, { recursive: true });

const force = process.argv.includes('--force');

const require = createRequire(path.resolve(__dirname, '../../package.json'));
let chromium;
try {
  ({ chromium } = require('@playwright/test'));
} catch {
  ({ chromium } = require('playwright'));
}

function hash(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hexToRgba(hex, a) {
  const clean = hex.replace('#', '');
  const n = parseInt(clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${a})`;
}

// ---------- Rich SVG scene generators per mood ----------
function moodSceneSvg(mood, palette, seed, w, h) {
  const [c1, c2, c3] = palette;
  const rand = rng(seed);
  const parts = [];

  // Base atmospheric glow
  const gx = Math.round(w * (0.25 + rand() * 0.5));
  const gy = Math.round(h * (0.2 + rand() * 0.45));
  parts.push(`
    <defs>
      <radialGradient id="g1" cx="${gx / w}" cy="${gy / h}" r="0.72">
        <stop offset="0%" stop-color="${c2}" stop-opacity="0.58"/>
        <stop offset="48%" stop-color="${c2}" stop-opacity="0.16"/>
        <stop offset="100%" stop-color="${c1}" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="g2" cx="${1 - gx / w}" cy="${0.82}" r="0.65">
        <stop offset="0%" stop-color="${c3}" stop-opacity="0.32"/>
        <stop offset="100%" stop-color="${c1}" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${c1}"/>
        <stop offset="55%" stop-color="${hexToRgba(c2, 0.35)}"/>
        <stop offset="100%" stop-color="#05070b"/>
      </linearGradient>
    </defs>
    <rect width="${w}" height="${h}" fill="${c1}"/>
    <rect width="${w}" height="${h}" fill="url(#sky)"/>
    <rect width="${w}" height="${h}" fill="url(#g1)"/>
    <rect width="${w}" height="${h}" fill="url(#g2)"/>
  `);

  if (mood === 'scifi') {
    // Stars + orbital rings + planet silhouette + light horizon
    for (let i = 0; i < 65; i++) {
      const sx = rand() * w;
      const sy = rand() * h * 0.72;
      const sr = 0.6 + rand() * 1.6;
      const op = (0.25 + rand() * 0.7).toFixed(2);
      parts.push(`<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="${sr.toFixed(1)}" fill="${c3}" opacity="${op}"/>`);
    }
    const px = w * (0.38 + rand() * 0.24);
    const py = h * (0.36 + rand() * 0.14);
    const pr = Math.min(w, h) * (0.18 + rand() * 0.12);
    parts.push(`<circle cx="${px}" cy="${py}" r="${pr}" fill="${c1}" stroke="${c2}" stroke-opacity="0.65" stroke-width="2"/>`);
    parts.push(`<circle cx="${px - pr * 0.15}" cy="${py - pr * 0.15}" r="${pr * 0.92}" fill="url(#g1)" opacity="0.5"/>`);
    parts.push(`<ellipse cx="${px}" cy="${py}" rx="${pr * 2.1}" ry="${pr * 0.42}" transform="rotate(${(-24 + rand() * 48).toFixed(1)} ${px} ${py})" fill="none" stroke="${c3}" stroke-opacity="0.45" stroke-width="1.5"/>`);
    parts.push(`<ellipse cx="${px}" cy="${py}" rx="${pr * 2.55}" ry="${pr * 0.54}" transform="rotate(${(-24 + rand() * 48).toFixed(1)} ${px} ${py})" fill="none" stroke="${c2}" stroke-opacity="0.28" stroke-width="1"/>`);
    parts.push(`<rect x="0" y="${h * 0.72}" width="${w}" height="1.5" fill="${c2}" opacity="0.5"/>`);
  } else if (mood === 'noir' || mood === 'mystery') {
    // Venetian blinds / rain streaks + dramatic city silhouettes + spotlight cone
    const bx = w * (0.25 + rand() * 0.5);
    parts.push(`<polygon points="${bx},0 ${bx - w * 0.42},${h} ${bx + w * 0.42},${h}" fill="${c2}" opacity="0.16"/>`);
    for (let i = 0; i < 14; i++) {
      const bw = w * (0.04 + rand() * 0.1);
      const bh = h * (0.18 + rand() * 0.36);
      const x = (i / 14) * w - 10;
      parts.push(`<rect x="${x.toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" fill="#06080d" opacity="${(0.55 + rand() * 0.35).toFixed(2)}"/>`);
      // tiny lit windows
      for (let wy = h - bh + 18; wy < h - 30; wy += 22) {
        if (rand() > 0.62) {
          parts.push(`<rect x="${(x + 8).toFixed(1)}" y="${wy.toFixed(1)}" width="${(bw * 0.28).toFixed(1)}" height="5" fill="${c3}" opacity="${(0.25 + rand() * 0.5).toFixed(2)}"/>`);
        }
      }
    }
    for (let i = 0; i < 42; i++) {
      const rx = rand() * w;
      const ry = rand() * h;
      const len = 35 + rand() * 90;
      parts.push(`<line x1="${rx.toFixed(1)}" y1="${ry.toFixed(1)}" x2="${(rx - 8).toFixed(1)}" y2="${(ry + len).toFixed(1)}" stroke="${c3}" stroke-opacity="0.14" stroke-width="1"/>`);
    }
  } else if (mood === 'action') {
    // Diagonal kinetic light slashes + angular mountain/bridge silhouette
    for (let i = 0; i < 7; i++) {
      const y = h * (0.12 + i * 0.11);
      const sw = 1 + rand() * 4;
      parts.push(`<line x1="-40" y1="${y}" x2="${w + 40}" y2="${y - h * 0.28}" stroke="${i % 2 ? c2 : c3}" stroke-opacity="${(0.18 + rand() * 0.32).toFixed(2)}" stroke-width="${sw}"/>`);
    }
    parts.push(`<polygon points="0,${h} 0,${h * 0.66} ${w * 0.32},${h * 0.48} ${w * 0.58},${h * 0.62} ${w * 0.85},${h * 0.44} ${w},${h * 0.58} ${w},${h}" fill="#07090f" opacity="0.82"/>`);
  } else if (mood === 'animated' || mood === 'fantasy') {
    // Layered storybook mountain/cloud silhouettes + glowing moon + floating lanterns/fireflies
    const mx = w * (0.3 + rand() * 0.4);
    const my = h * (0.24 + rand() * 0.14);
    const mr = Math.min(w, h) * 0.14;
    parts.push(`<circle cx="${mx}" cy="${my}" r="${mr * 1.7}" fill="${c3}" opacity="0.14"/>`);
    parts.push(`<circle cx="${mx}" cy="${my}" r="${mr}" fill="${c3}" opacity="0.86"/>`);
    for (let layer = 0; layer < 4; layer++) {
      const baseY = h * (0.56 + layer * 0.1);
      let d = `M 0 ${h} L 0 ${baseY}`;
      const steps = 6;
      for (let i = 1; i <= steps; i++) {
        const px = (w / steps) * i;
        const py = baseY + (rand() - 0.5) * h * 0.12;
        d += ` Q ${(px - w / steps / 2).toFixed(1)} ${(py - 28).toFixed(1)} ${px.toFixed(1)} ${py.toFixed(1)}`;
      }
      d += ` L ${w} ${h} Z`;
      parts.push(`<path d="${d}" fill="${layer === 3 ? '#070910' : c1}" opacity="${(0.35 + layer * 0.2).toFixed(2)}"/>`);
    }
    for (let i = 0; i < 28; i++) {
      const fx = rand() * w;
      const fy = h * 0.3 + rand() * h * 0.58;
      parts.push(`<circle cx="${fx.toFixed(1)}" cy="${fy.toFixed(1)}" r="${(1.5 + rand() * 3.5).toFixed(1)}" fill="${c3}" opacity="${(0.3 + rand() * 0.6).toFixed(2)}"/>`);
    }
  } else if (mood === 'horror') {
    // Eerie concentric eclipse + fog bands + gaunt vertical silhouettes
    const cx = w * 0.5;
    const cy = h * 0.38;
    const r = Math.min(w, h) * 0.19;
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${r * 1.45}" fill="${c2}" opacity="0.22"/>`);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="#040407" stroke="${c3}" stroke-opacity="0.45" stroke-width="2"/>`);
    for (let i = 0; i < 12; i++) {
      const tx = rand() * w;
      const tw = 3 + rand() * 9;
      parts.push(`<rect x="${tx.toFixed(1)}" y="${(h * 0.55).toFixed(1)}" width="${tw.toFixed(1)}" height="${(h * 0.45).toFixed(1)}" fill="#040407" opacity="0.72"/>`);
    }
  } else if (mood === 'classic') {
    // Art Deco geometric sunburst & Criterion archival framing
    const cx = w * 0.5;
    const cy = h * 0.42;
    for (let i = 0; i < 24; i++) {
      const ang = (i / 24) * Math.PI * 2;
      parts.push(`<line x1="${cx}" y1="${cy}" x2="${(cx + Math.cos(ang) * w).toFixed(1)}" y2="${(cy + Math.sin(ang) * h).toFixed(1)}" stroke="${c3}" stroke-opacity="0.08" stroke-width="1"/>`);
    }
    parts.push(`<rect x="${w * 0.08}" y="${h * 0.06}" width="${w * 0.84}" height="${h * 0.88}" fill="none" stroke="${c3}" stroke-opacity="0.32" stroke-width="1.5"/>`);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${Math.min(w, h) * 0.24}" fill="none" stroke="${c2}" stroke-opacity="0.55" stroke-width="2"/>`);
  } else {
    // Drama / Romance / Comedy / Doc: warm architectural light arches & layered horizon
    const cx = w * (0.32 + rand() * 0.36);
    const cy = h * (0.36 + rand() * 0.16);
    const r = Math.min(w, h) * (0.24 + rand() * 0.1);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${c2}" opacity="0.24"/>`);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="${r * 0.68}" fill="none" stroke="${c3}" stroke-opacity="0.38" stroke-width="1.5"/>`);
    parts.push(`<path d="M ${w * 0.15} ${h} L ${w * 0.15} ${h * 0.44} A ${w * 0.35} ${w * 0.35} 0 0 1 ${w * 0.85} ${h * 0.44} L ${w * 0.85} ${h} Z" fill="none" stroke="${c3}" stroke-opacity="0.2" stroke-width="1.5"/>`);
    parts.push(`<rect x="0" y="${h * 0.68}" width="${w}" height="${h * 0.32}" fill="#05070b" opacity="0.55"/>`);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice">${parts.join('')}</svg>`;
}

function posterHtml(item, isTv) {
  const seed = hash(`${isTv ? 'tv' : 'mv'}-${item.id}-${item.title}`);
  const layout = seed % 3; // 0: centered cinema, 1: Swiss top/bottom editorial, 2: lower-third prestige
  const [c1, c2, c3] = item.palette;
  const scene = moodSceneSvg(item.mood, item.palette, seed, 600, 900);
  const titleLen = item.title.length;
  const fontSize = titleLen > 24 ? 40 : titleLen > 17 ? 48 : titleLen > 11 ? 58 : 68;
  const fontFamily =
    item.mood === 'classic' || item.mood === 'drama' || item.mood === 'romance' || item.mood === 'mystery'
      ? "'Georgia', 'Times New Roman', serif"
      : "'SF Pro Display', -apple-system, 'Helvetica Neue', sans-serif";
  const subtitle = isTv ? `${item.network.toUpperCase()} ORIGINAL SERIES` : `${item.genres.slice(0, 2).join(' · ').toUpperCase()}`;
  const billing = isTv
    ? `${item.seasons} ${item.seasons === 1 ? 'SEASON' : 'SEASONS'} · ${item.cert} · ${item.year}`
    : `${item.year} · ${item.cert} · ${item.runtime} MIN`;

  const titleBlock = `
    <div class="meta-top">${esc(subtitle)}</div>
    <h1 class="title" style="font-size:${fontSize}px;font-family:${fontFamily}">${esc(item.title)}</h1>
    <div class="tagline">${esc(item.tagline)}</div>
  `;

  const alignClass = layout === 0 ? 'layout-center' : layout === 1 ? 'layout-top' : 'layout-bottom';

  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 600px; height: 900px; overflow: hidden; background: ${c1}; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif; }
  .frame { position: relative; width: 600px; height: 900px; overflow: hidden; }
  .bg { position: absolute; inset: 0; }
  .vignette {
    position: absolute; inset: 0;
    background:
      linear-gradient(180deg, rgba(4,6,11,0.62) 0%, rgba(4,6,11,0.08) 32%, rgba(4,6,11,0.18) 58%, rgba(4,6,11,0.92) 100%),
      radial-gradient(circle at 50% 42%, transparent 45%, rgba(0,0,0,0.48) 100%);
  }
  .grain {
    position: absolute; inset: 0; opacity: 0.08; mix-blend-mode: overlay;
    background-image: radial-gradient(rgba(255,255,255,0.65) 1px, transparent 0);
    background-size: 3px 3px;
  }
  .border-line {
    position: absolute; inset: 22px; border: 1px solid ${hexToRgba(c3, 0.22)}; pointer-events: none;
  }
  .content {
    position: relative; z-index: 2; width: 100%; height: 100%;
    padding: 52px 46px 42px;
    display: flex; flex-direction: column; justify-content: space-between;
  }
  .layout-center .hero { margin-top: auto; margin-bottom: auto; text-align: center; }
  .layout-top .hero { margin-top: 24px; text-align: left; }
  .layout-bottom .hero { margin-top: auto; margin-bottom: 24px; text-align: center; }
  .top-bar { display: flex; justify-content: space-between; align-items: center; font-size: 11px; letter-spacing: 0.24em; text-transform: uppercase; color: ${hexToRgba(c3, 0.78)}; }
  .pill { border: 1px solid ${hexToRgba(c3, 0.4)}; padding: 4px 10px; border-radius: 999px; font-weight: 600; backdrop-filter: blur(4px); background: rgba(0,0,0,0.28); }
  .meta-top { font-size: 12px; letter-spacing: 0.26em; text-transform: uppercase; color: ${c2}; margin-bottom: 16px; font-weight: 600; }
  .title { font-weight: 700; line-height: 1.03; letter-spacing: -0.015em; color: #ffffff; text-shadow: 0 12px 34px rgba(0,0,0,0.65); }
  .tagline { margin-top: 16px; font-size: 15px; line-height: 1.45; color: rgba(241,245,249,0.82); max-width: 440px; margin-left: auto; margin-right: auto; }
  .layout-top .tagline { margin-left: 0; }
  .footer { text-align: center; border-top: 1px solid rgba(255,255,255,0.14); padding-top: 18px; }
  .billing { font-size: 11px; letter-spacing: 0.24em; text-transform: uppercase; color: rgba(226,232,240,0.68); }
  .credits { margin-top: 8px; font-size: 9px; letter-spacing: 0.16em; text-transform: uppercase; color: rgba(226,232,240,0.42); }
</style></head>
<body>
  <div class="frame ${alignClass}">
    <div class="bg">${scene}</div>
    <div class="vignette"></div>
    <div class="grain"></div>
    <div class="border-line"></div>
    <div class="content">
      <div class="top-bar">
        <span>${isTv ? 'SERIES' : item.publicDomain ? 'ARCHIVAL EDITION' : 'FEATURE FILM'}</span>
        <span class="pill">${esc(item.cert)}</span>
      </div>
      <div class="hero">${titleBlock}</div>
      <div class="footer">
        <div class="billing">${esc(billing)}</div>
        <div class="credits">MUSE STUDIO ARCHIVE · DOLBY VISION · ATMOS MASTER</div>
      </div>
    </div>
  </div>
</body></html>`;
}

function backdropHtml(item, isTv, bespokePosterDataUri) {
  const seed = hash(`bg-${isTv ? 'tv' : 'mv'}-${item.id}`);
  const [c1, c2, c3] = item.palette;
  if (bespokePosterDataUri) {
    // Rich atmospheric widescreen composition derived directly from the bespoke poster artwork
    return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: 1280px; height: 720px; overflow: hidden; background: ${c1}; }
  .wrap { position: relative; width: 1280px; height: 720px; overflow: hidden; }
  .blur-bg {
    position: absolute; inset: -60px;
    background-image: url('${bespokePosterDataUri}');
    background-size: cover; background-position: center 35%;
    filter: blur(28px) saturate(1.18) brightness(0.68);
    transform: scale(1.12);
  }
  .art-right {
    position: absolute; right: 0; top: 0; width: 780px; height: 720px;
    background-image: url('${bespokePosterDataUri}');
    background-size: cover; background-position: center 22%;
    -webkit-mask-image: linear-gradient(90deg, transparent 0%, rgba(0,0,0,0.65) 32%, #000 72%);
    mask-image: linear-gradient(90deg, transparent 0%, rgba(0,0,0,0.65) 32%, #000 72%);
    filter: brightness(0.88) contrast(1.06);
  }
  .scrim {
    position: absolute; inset: 0;
    background:
      linear-gradient(90deg, rgba(6,8,13,0.92) 0%, rgba(6,8,13,0.55) 42%, rgba(6,8,13,0.12) 100%),
      linear-gradient(180deg, rgba(6,8,13,0.25) 0%, transparent 40%, rgba(6,8,13,0.88) 100%);
  }
</style></head>
<body><div class="wrap"><div class="blur-bg"></div><div class="art-right"></div><div class="scrim"></div></div></body></html>`;
  }

  const scene = moodSceneSvg(item.mood, item.palette, seed, 1280, 720);
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { margin: 0; padding: 0; }
  html, body { width: 1280px; height: 720px; overflow: hidden; background: ${c1}; }
  .wrap { position: relative; width: 1280px; height: 720px; }
  .scrim {
    position: absolute; inset: 0;
    background:
      linear-gradient(90deg, rgba(5,7,12,0.78) 0%, rgba(5,7,12,0.18) 55%, rgba(5,7,12,0.3) 100%),
      linear-gradient(180deg, rgba(5,7,12,0.2) 0%, transparent 45%, rgba(5,7,12,0.86) 100%);
  }
</style></head>
<body><div class="wrap">${scene}<div class="scrim"></div></div></body></html>`;
}

function albumHtml(album) {
  const seed = hash(`alb-${album.mbid}-${album.title}`);
  const rand = rng(seed);
  const [c1, c2, c3] = album.palette;
  const svgParts = [];

  if (album.style === 'prism') {
    svgParts.push(`<polygon points="300,95 490,420 110,420" fill="none" stroke="${c3}" stroke-width="2.5" opacity="0.82"/>`);
    svgParts.push(`<polygon points="300,135 450,395 150,395" fill="${c2}" opacity="0.22"/>`);
    for (let i = 0; i < 6; i++) {
      svgParts.push(`<line x1="0" y1="${230 + i * 14}" x2="600" y2="${340 - i * 26}" stroke="${i % 2 ? c2 : c3}" stroke-opacity="0.42" stroke-width="2"/>`);
    }
  } else if (album.style === 'coastal') {
    svgParts.push(`<circle cx="300" cy="230" r="95" fill="${c3}" opacity="0.82"/>`);
    for (let i = 0; i < 9; i++) {
      const y = 310 + i * 26;
      svgParts.push(`<path d="M 0 ${y} Q 150 ${y - 18} 300 ${y} T 600 ${y}" fill="none" stroke="${i % 2 ? c2 : c3}" stroke-opacity="${(0.6 - i * 0.05).toFixed(2)}" stroke-width="2.2"/>`);
    }
  } else if (album.style === 'monolith') {
    svgParts.push(`<rect x="235" y="105" width="130" height="330" fill="#07080d" stroke="${c2}" stroke-opacity="0.7" stroke-width="2"/>`);
    svgParts.push(`<rect x="260" y="135" width="80" height="270" fill="${c2}" opacity="0.16"/>`);
    svgParts.push(`<line x1="0" y1="435" x2="600" y2="435" stroke="${c3}" stroke-opacity="0.4" stroke-width="1.5"/>`);
  } else if (album.style === 'jazz') {
    // Blue Note / ECM asymmetric blocks
    svgParts.push(`<rect x="44" y="44" width="240" height="240" fill="${c2}" opacity="0.72"/>`);
    svgParts.push(`<circle cx="385" cy="315" r="145" fill="${c3}" opacity="0.22"/>`);
    svgParts.push(`<circle cx="385" cy="315" r="102" fill="none" stroke="${c3}" stroke-width="2.5" opacity="0.72"/>`);
    svgParts.push(`<line x1="44" y1="360" x2="556" y2="360" stroke="${c3}" stroke-opacity="0.35" stroke-width="1"/>`);
  } else if (album.style === 'rings') {
    for (let i = 1; i <= 8; i++) {
      svgParts.push(`<circle cx="300" cy="280" r="${i * 32}" fill="none" stroke="${i % 2 ? c2 : c3}" stroke-opacity="${(0.68 - i * 0.06).toFixed(2)}" stroke-width="${i === 4 ? 3 : 1.5}"/>`);
    }
  } else if (album.style === 'botanical') {
    for (let i = 0; i < 9; i++) {
      const ang = -55 + i * 14;
      svgParts.push(`<ellipse cx="300" cy="250" rx="28" ry="135" transform="rotate(${ang} 300 350)" fill="${i % 2 ? c2 : c3}" opacity="0.2"/>`);
    }
    svgParts.push(`<circle cx="300" cy="275" r="85" fill="none" stroke="${c3}" stroke-opacity="0.55" stroke-width="1.5"/>`);
  } else if (album.style === 'wave') {
    for (let i = 0; i < 14; i++) {
      const amp = 24 + (i % 5) * 18;
      const y = 175 + i * 16;
      svgParts.push(`<path d="M 40 ${y} C 180 ${y - amp}, 280 ${y + amp}, 420 ${y - amp * 0.5} S 540 ${y + amp * 0.4}, 560 ${y}" fill="none" stroke="${i % 2 ? c2 : c3}" stroke-opacity="0.52" stroke-width="2"/>`);
    }
  } else if (album.style === 'swiss') {
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 5; c++) {
        if (rand() > 0.35) {
          svgParts.push(`<rect x="${80 + c * 88}" y="${80 + r * 88}" width="72" height="72" rx="${rand() > 0.5 ? 36 : 4}" fill="${(r + c) % 2 ? c2 : c3}" opacity="${(0.18 + rand() * 0.45).toFixed(2)}"/>`);
        }
      }
    }
  } else if (album.style === 'vinyl') {
    svgParts.push(`<circle cx="300" cy="270" r="185" fill="#090a0f" stroke="${c3}" stroke-opacity="0.24" stroke-width="2"/>`);
    for (let r = 75; r <= 170; r += 12) {
      svgParts.push(`<circle cx="300" cy="270" r="${r}" fill="none" stroke="#ffffff" stroke-opacity="0.06" stroke-width="1"/>`);
    }
    svgParts.push(`<circle cx="300" cy="270" r="62" fill="${c2}" opacity="0.88"/>`);
    svgParts.push(`<circle cx="300" cy="270" r="10" fill="${c1}"/>`);
  } else {
    // minimal
    svgParts.push(`<rect x="130" y="130" width="340" height="340" fill="none" stroke="${c3}" stroke-opacity="0.45" stroke-width="1.5"/>`);
    svgParts.push(`<circle cx="300" cy="270" r="110" fill="${c2}" opacity="0.42"/>`);
    svgParts.push(`<line x1="130" y1="270" x2="470" y2="270" stroke="${c3}" stroke-opacity="0.5" stroke-width="1"/>`);
  }

  const titleSize = album.title.length > 22 ? 26 : album.title.length > 15 ? 32 : 38;
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 600px; height: 600px; overflow: hidden; background: ${c1}; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif; }
  .sleeve {
    position: relative; width: 600px; height: 600px;
    background: radial-gradient(circle at 30% 20%, ${hexToRgba(c2, 0.36)}, ${c1} 72%);
  }
  .art { position: absolute; inset: 0; }
  .scrim { position: absolute; inset: 0; background: linear-gradient(180deg, rgba(0,0,0,0.34) 0%, transparent 32%, transparent 62%, rgba(0,0,0,0.78) 100%); }
  .grain { position: absolute; inset: 0; opacity: 0.08; background-image: radial-gradient(rgba(255,255,255,0.6) 1px, transparent 0); background-size: 3px 3px; }
  .inner { position: relative; z-index: 2; width: 100%; height: 100%; padding: 34px 36px; display: flex; flex-direction: column; justify-content: space-between; }
  .top { display: flex; justify-content: space-between; font-size: 11px; letter-spacing: 0.22em; text-transform: uppercase; color: rgba(248,250,252,0.76); font-weight: 600; }
  .bottom { display: flex; flex-direction: column; gap: 6px; }
  .title { font-size: ${titleSize}px; font-weight: 700; line-height: 1.08; letter-spacing: -0.02em; text-shadow: 0 6px 20px rgba(0,0,0,0.55); }
  .artist { font-size: 14px; letter-spacing: 0.16em; text-transform: uppercase; color: ${c3}; font-weight: 600; }
</style></head>
<body>
  <div class="sleeve">
    <svg class="art" viewBox="0 0 600 600" width="600" height="600">${svgParts.join('')}</svg>
    <div class="scrim"></div>
    <div class="grain"></div>
    <div class="inner">
      <div class="top">
        <span>${esc(album.genres[0] || 'LOSSLESS')}</span>
        <span>${album.year}</span>
      </div>
      <div class="bottom">
        <div class="artist">${esc(album.artistName)}</div>
        <div class="title">${esc(album.title)}</div>
      </div>
    </div>
  </div>
</body></html>`;
}

function personHtml(person) {
  const [c1, c2] = person.palette;
  const initials = person.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 400px; height: 600px; overflow: hidden; background: ${c1}; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif; }
  .card {
    position: relative; width: 400px; height: 600px;
    background: radial-gradient(circle at 50% 34%, ${hexToRgba(c2, 0.42)}, ${c1} 72%);
    display: flex; flex-direction: column; justify-content: flex-end; align-items: center; padding: 36px;
  }
  .silhouette { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding-bottom: 40px; }
  .monogram {
    position: relative; z-index: 2; width: 120px; height: 120px; border-radius: 999px;
    border: 1.5px solid ${hexToRgba(c2, 0.7)}; background: rgba(6,8,14,0.45);
    display: flex; align-items: center; justify-content: center;
    font-size: 42px; font-weight: 700; letter-spacing: 0.08em; color: #fff;
    margin-bottom: auto; margin-top: 155px;
    box-shadow: 0 20px 50px rgba(0,0,0,0.45);
  }
  .name { position: relative; z-index: 2; font-size: 24px; font-weight: 700; text-align: center; letter-spacing: -0.01em; }
  .role { position: relative; z-index: 2; margin-top: 6px; font-size: 11px; letter-spacing: 0.24em; text-transform: uppercase; color: ${c2}; font-weight: 600; }
</style></head>
<body>
  <div class="card">
    <svg class="silhouette" viewBox="0 0 400 600" width="400" height="600">
      <circle cx="200" cy="215" r="76" fill="${c2}" opacity="0.16"/>
      <path d="M 65 560 C 65 410, 125 350, 200 350 C 275 350, 335 410, 335 560 Z" fill="#06080f" opacity="0.52"/>
    </svg>
    <div class="monogram">${esc(initials)}</div>
    <div class="name">${esc(person.name)}</div>
    <div class="role">${esc(person.department)}</div>
  </div>
</body></html>`;
}

// Build work queue
const jobs = [];

for (const m of MOVIES) {
  const bespokePoster = m.posterArt ? path.join(ARTWORK_DIR, m.posterArt) : path.join(ARTWORK_DIR, `movie-${m.id}.jpg`);
  const hasBespokePoster = fs.existsSync(bespokePoster);
  if (!hasBespokePoster) {
    const out = path.join(GENERATED_DIR, `movie-${m.id}.jpg`);
    if (force || !fs.existsSync(out)) {
      jobs.push({ out, w: 600, h: 900, html: () => posterHtml(m, false) });
    }
  }
  if (!m.backdropArt && !fs.existsSync(path.join(ARTWORK_DIR, `bg-${m.id}.jpg`))) {
    const out = path.join(GENERATED_DIR, `bg-${m.id}.jpg`);
    if (force || !fs.existsSync(out)) {
      let dataUri = null;
      if (hasBespokePoster) {
        dataUri = `data:image/jpeg;base64,${fs.readFileSync(bespokePoster).toString('base64')}`;
      }
      jobs.push({ out, w: 1280, h: 720, html: () => backdropHtml(m, false, dataUri) });
    }
  }
}

for (const s of SHOWS) {
  const bespokePoster = s.posterArt ? path.join(ARTWORK_DIR, s.posterArt) : path.join(ARTWORK_DIR, `tv-${s.id}.jpg`);
  const hasBespokePoster = fs.existsSync(bespokePoster);
  if (!hasBespokePoster) {
    const out = path.join(GENERATED_DIR, `tv-${s.id}.jpg`);
    if (force || !fs.existsSync(out)) {
      jobs.push({ out, w: 600, h: 900, html: () => posterHtml(s, true) });
    }
  }
  if (!s.backdropArt && !fs.existsSync(path.join(ARTWORK_DIR, `bg-${s.id}.jpg`))) {
    const out = path.join(GENERATED_DIR, `bg-${s.id}.jpg`);
    if (force || !fs.existsSync(out)) {
      let dataUri = null;
      if (hasBespokePoster) {
        dataUri = `data:image/jpeg;base64,${fs.readFileSync(bespokePoster).toString('base64')}`;
      }
      jobs.push({ out, w: 1280, h: 720, html: () => backdropHtml(s, true, dataUri) });
    }
  }
}

for (const a of ALBUMS) {
  const bespokeCover = a.coverArt ? path.join(ARTWORK_DIR, a.coverArt) : path.join(ARTWORK_DIR, `album-${a.mbid}.jpg`);
  if (!fs.existsSync(bespokeCover)) {
    const out = path.join(GENERATED_DIR, `album-${a.mbid}.jpg`);
    if (force || !fs.existsSync(out)) {
      jobs.push({ out, w: 600, h: 600, html: () => albumHtml(a) });
    }
  }
}

for (const p of PEOPLE) {
  if (!fs.existsSync(path.join(ARTWORK_DIR, `person-${p.id}.jpg`))) {
    const out = path.join(GENERATED_DIR, `person-${p.id}.jpg`);
    if (force || !fs.existsSync(out)) {
      jobs.push({ out, w: 400, h: 600, html: () => personHtml(p) });
    }
  }
}

if (jobs.length === 0) {
  console.log('All Tour Demo artwork already generated. Pass --force to regenerate.');
  process.exit(0);
}

console.log(`Generating ${jobs.length} Tour Demo artworks via Playwright...`);
const browser = await chromium.launch({ headless: true });
const WORKERS = 4;
let idx = 0;
let done = 0;

async function worker() {
  const ctx = await browser.newContext({ deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  while (true) {
    const myIdx = idx++;
    if (myIdx >= jobs.length) break;
    const job = jobs[myIdx];
    await page.setViewportSize({ width: job.w, height: job.h });
    await page.setContent(job.html(), { waitUntil: 'load' });
    await page.screenshot({ path: job.out, type: 'jpeg', quality: 86 });
    done++;
    if (done % 50 === 0 || done === jobs.length) {
      console.log(`  [${done}/${jobs.length}] generated`);
    }
  }
  await ctx.close();
}

await Promise.all(Array.from({ length: WORKERS }, () => worker()));
await browser.close();
console.log('Done! Generated artwork stored in', GENERATED_DIR);
