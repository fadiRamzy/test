import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * يولّد ملف عامل الخدمة (Service Worker) بعد البناء مع قائمة أصول مُهشّرة،
 * بحيث تعمل النسخة المبنية بالكامل دون اتصال، وتحت أي مسار فرعي على GitHub Pages.
 * لا يتم تخزين أي سجلات عمل في الـ Cache — فقط أصول التطبيق.
 *
 * إصدار الـ Cache يُحسب من محتوى الملفات الفعلي (وليس أسمائها فقط)،
 * فتضمن أي نسخة نشر جديدة تدويرًا كاملاً للذاكرة المؤقتة واستبدال الأصول القديمة.
 */
function serviceWorkerPlugin(): Plugin {
  return {
    name: 'generate-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const files = Object.keys(bundle).filter(
        (f) => !f.endsWith('.map') && f !== 'sw.js' && !f.endsWith('.txt'),
      );
      files.push('index.html', 'favicon-delinquency.svg', 'manifest.webmanifest', '.nojekyll');
      const list = Array.from(new Set(files)).sort();

      // بصمة المحتوى: أي تغيير في أي أصل (بما فيه index.html والملفات الثابتة)
      // يغيّر VERSION → sw.js يتغير → المتصفح يثبّت نسخة جديدة ويستبدل الذاكرة بالكامل.
      const hash = createHash('sha256');
      for (const f of list) {
        const item = bundle[f];
        let content: string | Uint8Array;
        if (item) {
          content = item.type === 'chunk' ? item.code : item.source;
        } else {
          // ملفات خارج حزمة Rollup (public/ و index.html المصدر): تُقرأ من القرص.
          const candidates = [
            fileURLToPath(new URL('./public/' + f, import.meta.url)),
            fileURLToPath(new URL('./' + f, import.meta.url)),
          ];
          content = f;
          for (const candidate of candidates) {
            try {
              content = readFileSync(candidate);
              break;
            } catch {
              /* جرّب المسار التالي */
            }
          }
        }
        hash.update(f).update('\0').update(content).update('\0');
      }
      const version = hash.digest('hex').slice(0, 12);

      const source = `/* عامل الخدمة — يُولَّد آليًا أثناء البناء. لا تُخزَّن سجلات العمل هنا. */
const VERSION = ${JSON.stringify(version)};
const CACHE = 'roms-assets-' + VERSION;
const BASE = new URL('./', self.location.href).href;
const ASSETS = ${JSON.stringify(list)};

// التثبيت: إذا فشل تخزين أي أصل يُرفض التثبيت وتبقى النسخة السابقة تعمل بذاكرتها سليمة.
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(ASSETS.map((f) => new URL(f, BASE).href)))
      .then(() => self.skipWaiting()),
  );
});

// التفعيل: حذف ذاكرات الإصدارات السابقة فورًا — كل نشر جديد يستبدل الأصول القديمة.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // مطابقة داخل ذاكرة الإصدار الحالي (تتجاهل ترويسة Vary التي يضيفها المضيف)
  const matchCurrent = async (target) => {
    const cache = await caches.open(CACHE);
    return (await cache.match(target, { ignoreVary: true })) || (await cache.match(target));
  };

  // مطابقة في أي ذاكرة متبقية (احتياطية أثناء انتقال التحكم بين الإصدارات)
  const matchAny = async (target) =>
    (await caches.match(target, { ignoreVary: true })) || (await caches.match(target));

  // التنقل: الشبكة أولًا مع تجاوز ذاكرة HTTP (cache: 'no-cache') حتى لا تُخدم
  // نسخة HTML قديمة تشير إلى أصول محذوفة بعد نشر جديد (سبب شاشة بيضاء متكررة).
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(new Request(request, { cache: 'no-cache' }))
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => {
          const cached =
            (await matchCurrent(request)) ||
            (await matchCurrent(new URL('index.html', BASE).href)) ||
            (await matchCurrent(new URL('./', BASE).href)) ||
            (await matchAny(request)) ||
            (await matchAny(new URL('index.html', BASE).href));
          return (
            cached ||
            new Response('غير متصل بالإنترنت — افتح التطبيق مرة واحدة وأنت متصل لتخزين أصوله.', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            })
          );
        }),
    );
    return;
  }

  // الأصول: من الذاكرة المؤقتة أولًا، ثم الشبكة، ثم أي ذاكرة متبقية.
  event.respondWith(
    (async () => {
      const cached = await matchCurrent(request);
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      } catch {
        const late = (await matchAny(request)) || (await matchCurrent(request));
        if (late) return late;
        return new Response('', { status: 504 });
      }
    })(),
  );
});
`;
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

/**
 * يكتب ملف .nojekyll داخل مجلد البناء (dist) حتى لا تعالج GitHub Pages
 * المخرجات عبر Jekyll، ويكون الملف موجودًا فعلًا ضمن أصول عامل الخدمة.
 * لا يُضاف إلى مجلد public كي تبقى قائمة ملفات المصدر كما هي.
 */
function noJekyllPlugin(): Plugin {
  let outDir = 'dist';
  return {
    name: 'emit-nojekyll',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      writeFileSync(resolve(outDir, '.nojekyll'), '');
    },
  };
}

export default defineConfig({
  // اسم المستودع على GitHub Pages: https://fadiRamzy.github.io/test/
  base: '/test/',
  plugins: [react(), noJekyllPlugin(), serviceWorkerPlugin()],
  build: {
    target: 'es2020',
    outDir: 'dist',
    assetsInlineLimit: 0,
    sourcemap: false,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      // صفحة واحدة: index.html ← نظام تحليل ترحيل المتأخرات الشهري
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: false,
    // يسمح بمعاينة التطبيق عبر نطاقات الاستضافة المؤقتة (لا يؤثر على النشر الثابت)
    allowedHosts: true,
  },
  preview: {
    host: '0.0.0.0',
    allowedHosts: true,
  },
});
