import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const JS_MINIFY_TARGETS = ['script.js', 'sw.js'];
const CSS_MINIFY_TARGETS = ['style.css'];
const HTML_MINIFY_TARGETS = [
  'index.html',
  'privacy.html',
  'terms.html',
  'manual.html',
  'rules.html',
  'egg-plaza-3d.html'
];

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function logSaving(relPath, beforeBytes, afterBytes) {
  const pct = beforeBytes > 0 ? (((beforeBytes - afterBytes) / beforeBytes) * 100).toFixed(1) : '0.0';
  console.log(`  ${relPath.padEnd(22)} ${formatKb(beforeBytes).padStart(10)} -> ${formatKb(afterBytes).padStart(10)}  (-${pct}%)`);
}

function copyRecursive(src, dest) {
  const entries = fs.readdirSync(src, { withFileTypes: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function compactHtml(html) {
  const placeholders = [];
  const protect = (match) => {
    const token = `__VORTEX_PROTECT_${placeholders.length}__`;
    placeholders.push(match);
    return token;
  };

  // Protege <script>, <pre>, <textarea> e <code> integralmente
  let out = html.replace(/<(script|pre|textarea|code)\b[^>]*>[\s\S]*?<\/\1>/gi, protect);

  // Minifica blocos <style> inline com esbuild (sem tocar nos atributos da tag)
  const styleBlocks = [];
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, open, body, close) => {
    const idx = styleBlocks.length;
    styleBlocks.push({ open, body, close });
    return `__VORTEX_STYLE_${idx}__`;
  });

  // Remove comentários HTML (preservando eventuais comentários condicionais IE)
  out = out.replace(/<!--(?!\[if[\s\S]*?\]>)[\s\S]*?-->/g, '');

  // Remove indentação por linha e linhas em branco sem alterar espaços internos de texto
  out = out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');

  // Colapsa quebras de linha entre tags de bloco puras mantendo segurança para elementos inline
  out = out.replace(/>\n</g, '><');

  // Restaura e minifica blocos <style>
  for (let i = 0; i < styleBlocks.length; i++) {
    const { open, body, close } = styleBlocks[i];
    let minBody = body;
    try {
      const res = await esbuild.transform(body, {
        loader: 'css',
        minify: true,
        legalComments: 'none'
      });
      minBody = res.code.trim();
    } catch (_) {
      minBody = body.trim();
    }
    out = out.replace(`__VORTEX_STYLE_${i}__`, () => `${open}${minBody}${close}`);
  }

  // Restaura blocos protegidos
  for (let i = 0; i < placeholders.length; i++) {
    out = out.replace(`__VORTEX_PROTECT_${i}__`, () => placeholders[i]);
  }

  return out;
}

async function build() {
  const startedAt = Date.now();
  console.log('[build-dist] Gerando build otimizado em dist/...');

  if (!fs.existsSync(PUBLIC_DIR)) {
    throw new Error(`Diretório public/ não encontrado em ${PUBLIC_DIR}`);
  }

  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  copyRecursive(PUBLIC_DIR, DIST_DIR);

  let totalBefore = 0;
  let totalAfter = 0;

  for (const rel of JS_MINIFY_TARGETS) {
    const filePath = path.join(DIST_DIR, rel);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const before = Buffer.byteLength(raw, 'utf8');
    const res = await esbuild.transform(raw, {
      loader: 'js',
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
      target: 'es2020',
      legalComments: 'none'
    });
    fs.writeFileSync(filePath, res.code, 'utf8');
    const after = Buffer.byteLength(res.code, 'utf8');
    totalBefore += before;
    totalAfter += after;
    logSaving(rel, before, after);
  }

  for (const rel of CSS_MINIFY_TARGETS) {
    const filePath = path.join(DIST_DIR, rel);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const before = Buffer.byteLength(raw, 'utf8');
    const res = await esbuild.transform(raw, {
      loader: 'css',
      minify: true,
      legalComments: 'none'
    });
    fs.writeFileSync(filePath, res.code, 'utf8');
    const after = Buffer.byteLength(res.code, 'utf8');
    totalBefore += before;
    totalAfter += after;
    logSaving(rel, before, after);
  }

  for (const rel of HTML_MINIFY_TARGETS) {
    const filePath = path.join(DIST_DIR, rel);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const before = Buffer.byteLength(raw, 'utf8');
    const compacted = await compactHtml(raw);
    fs.writeFileSync(filePath, compacted, 'utf8');
    const after = Buffer.byteLength(compacted, 'utf8');
    totalBefore += before;
    totalAfter += after;
    logSaving(rel, before, after);
  }

  const totalPct = totalBefore > 0 ? (((totalBefore - totalAfter) / totalBefore) * 100).toFixed(1) : '0.0';
  console.log('  --------------------------------------------------------');
  console.log(`  TOTAL                  ${formatKb(totalBefore).padStart(10)} -> ${formatKb(totalAfter).padStart(10)}  (-${totalPct}%)`);
  console.log(`[build-dist] Concluído em ${Date.now() - startedAt} ms.`);
}

build().catch((err) => {
  console.error('[build-dist] Erro fatal:', err);
  process.exit(1);
});
