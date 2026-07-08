const fs = require('fs');
const path = require('path');
const matter = require('gray-matter');
const { marked } = require('marked');
// Load puppeteer lazily inside functions to avoid bundling it at build time
let puppeteer;
let puppeteerCore;
let chromium;

function escapeHtml(value) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

// Tipos de bloque destacado (callouts) y su etiqueta por defecto.
const CALLOUT_TYPES = {
    important: 'Important',
    warning: 'Warning',
    danger: 'Danger',
    note: 'Note',
    info: 'Info',
    tip: 'Tip',
    success: 'Success',
    quote: 'Quote'
};

// Convierte los marcadores de callout en bloques HTML antes de pasar por marked.
// Soporta:
//   /<tipo>-start [título]   ... contenido markdown multilínea ...   /<tipo>-end
//   /<tipo>-line <texto>     (variante de una sola línea)
// Se inyectan líneas en blanco alrededor del contenido para que marked siga
// interpretando el interior como markdown (igual idea que /new-page).
function transformCallouts(markdownContent) {
    if (!markdownContent || typeof markdownContent !== 'string') {
        return markdownContent || '';
    }

    const types = Object.keys(CALLOUT_TYPES).join('|');
    const startRe = new RegExp(`^\\s*\\/(${types})-start\\b[ \\t]*(.*)$`, 'i');
    const endRe = new RegExp(`^\\s*\\/(?:${types})-end\\s*$`, 'i');
    const lineRe = new RegExp(`^\\s*\\/(${types})-line\\b[ \\t]+(.*)$`, 'i');

    const lines = markdownContent.split('\n');
    const out = [];
    let openCount = 0;

    const openCallout = (type, title) => {
        const label = title && title.trim() ? escapeHtml(title.trim()) : CALLOUT_TYPES[type];
        out.push('');
        out.push(`<div class="callout callout-${type}">`);
        out.push(`<p class="callout-title">${label}</p>`);
        out.push('<div class="callout-body">');
        out.push('');
    };

    const closeCallout = () => {
        out.push('');
        out.push('</div>');
        out.push('</div>');
        out.push('');
    };

    for (const line of lines) {
        let match;
        if ((match = startRe.exec(line))) {
            openCallout(match[1].toLowerCase(), match[2]);
            openCount += 1;
        } else if (endRe.test(line)) {
            if (openCount > 0) {
                closeCallout();
                openCount -= 1;
            }
            // Marcador de cierre huérfano: se descarta silenciosamente.
        } else if ((match = lineRe.exec(line))) {
            openCallout(match[1].toLowerCase(), '');
            out.push(match[2]);
            closeCallout();
        } else {
            out.push(line);
        }
    }

    // Cierra cualquier callout que se haya quedado abierto para no romper el HTML.
    while (openCount > 0) {
        closeCallout();
        openCount -= 1;
    }

    return out.join('\n');
}

function highlightBash(code) {
    let highlighted = code;

    highlighted = highlighted.replace(/(^|\n)(\s*)(curl)(\b)/g, '$1$2<span class="tok-command">$3</span>$4');
    highlighted = highlighted.replace(/(^|\s)(-{1,2}[a-zA-Z][a-zA-Z0-9-]*)/g, '$1<span class="tok-option">$2</span>');
    highlighted = highlighted.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, "<span class=\"tok-string\">'$1'</span>");
    highlighted = highlighted.replace(/\bhttps?:\/\/[^\s'\"]+/g, '<span class="tok-url">$&</span>');

    return highlighted;
}

function toSafeJsString(value) {
    return JSON.stringify(String(value || ''));
}

// Lenguajes de fence que se renderizan como diagramas mermaid sin necesidad
// de escribir ```mermaid. La clave es el lenguaje en minúsculas y el valor la
// palabra clave con la capitalización que exige mermaid.
const MERMAID_ALIAS_KEYWORDS = {
    sequencediagram: 'sequenceDiagram',
    flowchart: 'flowchart'
};

// Devuelve el código mermaid final para un bloque. Para los alias
// (```sequenceDiagram, ```flowchart TD, ...) antepone la cabecera del diagrama
// si el contenido no la incluye ya.
function buildMermaidSource(rawLang, text) {
    const language = (rawLang || '').toLowerCase();
    if (language === 'mermaid') {
        return text || '';
    }

    const firstWord = language.split(/\s+/)[0];
    const keyword = MERMAID_ALIAS_KEYWORDS[firstWord];
    if (!keyword) {
        return text || '';
    }

    const content = text || '';
    if (content.trimStart().toLowerCase().startsWith(firstWord)) {
        return content;
    }

    const extra = (rawLang || '').trim().split(/\s+/).slice(1).join(' ');
    const header = extra ? `${keyword} ${extra}` : keyword;
    return `${header}\n${content}`;
}

function isMermaidLanguage(language) {
    if (language === 'mermaid') {
        return true;
    }
    return Boolean(MERMAID_ALIAS_KEYWORDS[language.split(/\s+/)[0]]);
}

function generateTOC(tokens) {
    let tocHtml = '<div class="toc" id="summary"><h1>Summary</h1><ul>';
    const headings = tokens.filter((t) => t.type === 'heading' && t.depth <= 3);

    headings.forEach((h) => {
        const id = h.text.toLowerCase().replace(/[^\w]+/g, '-');
        tocHtml += `<li class="toc-level-${h.depth}"><a href="#${id}">${h.text}</a></li>`;
    });

    tocHtml += '</ul></div>';
    return tocHtml;
}

function buildRenderer() {
    const renderer = new marked.Renderer();

    renderer.heading = function ({ tokens, depth }) {
        const text = this.parser.parseInline(tokens);
        const id = text.toLowerCase().replace(/[^\w]+/g, '-');
        return `<h${depth} id="${id}">${text}</h${depth}>\n`;
    };

    renderer.code = function ({ text, lang }) {
        const rawLang = lang || '';
        const language = rawLang.toLowerCase();
        const escapedCode = escapeHtml(text || '');

        if (language.startsWith('chart-')) {
            const type = rawLang.substring(6);
            try {
                const chartData = JSON.parse(text);
                const chartId = 'chart-' + Math.random().toString(36).slice(2, 11);
                const config = {
                    type,
                    data: chartData.data ? chartData.data : chartData,
                    options: chartData.options || {}
                };

                if (config.options.animation === undefined) {
                    config.options.animation = false;
                }
                if (config.options.responsive === undefined) {
                    config.options.responsive = true;
                }
                if (config.options.maintainAspectRatio === undefined) {
                    config.options.maintainAspectRatio = false;
                }

                return `
<div class="chart-container" style="position: relative; height:400px; width:100%; margin: 20px auto; page-break-inside: avoid;">
    <canvas id="${chartId}"></canvas>
</div>
<script>
    window.chartInitQueue = window.chartInitQueue || [];
    window.chartInitQueue.push(function() {
        try {
            const ctx = document.getElementById('${chartId}').getContext('2d');
            new Chart(ctx, ${JSON.stringify(config)});
        } catch (err) {
            console.error('Error initializing chart ${chartId}:', err);
        }
    });
</script>
`;
            } catch (error) {
                return `<pre style="color:red; border:1px solid red; padding:10px;">Error parsing chart JSON: ${error.message}</pre><pre><code>${escapedCode}</code></pre>\n`;
            }
        }

        if (['bash', 'sh', 'shell', 'zsh'].includes(language)) {
            const highlighted = highlightBash(escapedCode);
            return `<pre><code class="language-${language}">${highlighted}</code></pre>\n`;
        }

        if (isMermaidLanguage(language)) {
            const diagramId = 'mermaid-' + Math.random().toString(36).slice(2, 11);
            const source = toSafeJsString(buildMermaidSource(rawLang, text));

            return `
<div class="mermaid-block" style="margin: 20px 0; page-break-inside: avoid;">
    <div id="${diagramId}" class="mermaid-container"></div>
</div>
<script>
    window.mermaidInitQueue = window.mermaidInitQueue || [];
    window.mermaidInitQueue.push(async function() {
        const container = document.getElementById('${diagramId}');
        if (!container || !window.mermaid) {
            return;
        }
        try {
            const renderResult = await window.mermaid.render('${diagramId}-svg', ${source});
            container.innerHTML = renderResult.svg;
        } catch (err) {
            container.innerHTML = '<pre style="color:#b91c1c; border:1px solid #fecaca; background:#fef2f2; padding:10px; border-radius:8px;">Mermaid render error: ' + String(err && err.message ? err.message : err) + '</pre>';
        }
    });
</script>
`;
        }

        if (language) {
            return `<pre><code class="language-${language}">${escapedCode}</code></pre>\n`;
        }

        return `<pre><code>${escapedCode}</code></pre>\n`;
    };

    return renderer;
}

function resolveColors(colors = {}) {
    return {
        mainColor: colors.mainColor || '#5F6B7A',
        secondaryColor: colors.secondaryColor || '#64748B',
        bgDarkObsidian: colors.bgDarkObsidian || '#111827',
        bgDarkGray: colors.bgDarkGray || '#374151',
        bgMediumGray: colors.bgMediumGray || '#6B7280',
        bgLightGray: colors.bgLightGray || '#E5E7EB'
    };
}

// Variables de tema mermaid derivadas de la paleta corporativa: nodos blancos
// con borde en el color principal, y los fondos que por defecto son amarillos
// (subgraphs, notas, etiquetas de loop/alt) en gris claro.
function buildMermaidThemeVariables(colors) {
    const resolved = resolveColors(colors);

    return {
        fontFamily: 'Poppins, sans-serif',
        primaryColor: '#FFFFFF',
        primaryTextColor: resolved.bgDarkObsidian,
        primaryBorderColor: resolved.mainColor,
        secondaryColor: resolved.bgLightGray,
        secondaryBorderColor: resolved.bgMediumGray,
        tertiaryColor: resolved.bgLightGray,
        tertiaryBorderColor: resolved.bgMediumGray,
        lineColor: resolved.bgDarkGray,
        textColor: resolved.bgDarkObsidian,
        titleColor: resolved.bgDarkObsidian,
        clusterBkg: resolved.bgLightGray,
        clusterBorder: resolved.bgMediumGray,
        edgeLabelBackground: resolved.bgLightGray,
        noteBkgColor: resolved.bgLightGray,
        noteBorderColor: resolved.bgMediumGray,
        noteTextColor: resolved.bgDarkObsidian,
        actorBorder: resolved.mainColor,
        actorTextColor: resolved.bgDarkObsidian,
        labelBoxBkgColor: resolved.bgLightGray,
        labelBoxBorderColor: resolved.bgMediumGray,
        labelTextColor: resolved.bgDarkObsidian,
        loopTextColor: resolved.bgDarkObsidian,
        activationBkgColor: resolved.bgLightGray,
        activationBorderColor: resolved.bgMediumGray,
        signalColor: resolved.bgDarkGray,
        signalTextColor: resolved.bgDarkObsidian,
        sequenceNumberColor: '#FFFFFF'
    };
}

function applyColorOverrides(template, colors = {}) {
    const resolvedColors = resolveColors(colors);

    const override = `
<style>
:root {
    --main-color: ${resolvedColors.mainColor};
    --secondary-color: ${resolvedColors.secondaryColor};
    --main-gradient: linear-gradient(90deg, ${resolvedColors.mainColor} 0%, ${resolvedColors.secondaryColor} 100%);
    --bg-dark-obsidian: ${resolvedColors.bgDarkObsidian};
    --bg-dark-gray: ${resolvedColors.bgDarkGray};
    --bg-medium-gray: ${resolvedColors.bgMediumGray};
    --bg-light-gray: ${resolvedColors.bgLightGray};
}
</style>
`;

    if (template.includes('</head>')) {
        return template.replace('</head>', `${override}</head>`);
    }

    return `${override}${template}`;
}

function absolutizeAssetPaths(bodyHtml, basePath) {
    if (!basePath) {
        return bodyHtml;
    }

    return bodyHtml.replace(/src="(assets\/[^"]+)"/g, (match, relativePath) => {
        const absolute = path.join(basePath, relativePath);
        return `src="file://${absolute}"`;
    });
}

function resolveTemplatePath(templateName = 'base_report') {
    const roots = [
        process.cwd(),
        __dirname,
        path.resolve(__dirname, '..'),
        path.resolve(__dirname, '../..')
    ];

    const requestedName = templateName || 'base_report';
    const fallbacks = requestedName === 'base_report' ? [] : ['base_report'];
    const namesToTry = [requestedName, ...fallbacks];

    const candidates = [];
    for (const root of roots) {
        for (const name of namesToTry) {
            candidates.push(path.resolve(root, name, 'template.html'));
            candidates.push(path.resolve(root, 'public', name, 'template.html'));
        }
    }

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }

    throw new Error(
        `No template.html found for template "${requestedName}". Checked: ${candidates.join(', ')}`
    );
}

function resolveImageAsBase64(filePath) {
    if (!filePath || !fs.existsSync(filePath)) {
        return '';
    }

    return 'data:image/png;base64,' + fs.readFileSync(filePath).toString('base64');
}

function stripLeadingFrontmatter(markdownContent) {
    if (!markdownContent || typeof markdownContent !== 'string') {
        return '';
    }

    const lines = markdownContent.split('\n');
    if (lines[0]?.trim() !== '---') {
        return markdownContent;
    }

    for (let i = 1; i < lines.length; i += 1) {
        if (lines[i].trim() === '---') {
            return lines.slice(i + 1).join('\n').replace(/^\n+/, '');
        }
    }

    return markdownContent;
}

const CODE_FENCE_REGEX = /^\s*(`{3,}|~{3,})/;

// El título del documento es el primer encabezado `# ` del markdown (fuera de
// bloques de código y del frontmatter). Ya no se lee de frontmatter.
function extractTitleFromMarkdown(markdownContent) {
    const content = normalizeDashedCodeFences(stripLeadingFrontmatter(markdownContent));

    let inCodeBlock = false;
    for (const line of content.split('\n')) {
        if (CODE_FENCE_REGEX.test(line)) {
            inCodeBlock = !inCodeBlock;
            continue;
        }
        if (inCodeBlock) continue;

        const match = line.match(/^# +(.*\S)/);
        if (match) {
            return match[1].trim();
        }
    }

    return '';
}

// Prepara el markdown para imprimir: elimina el `# ` del título (ya aparece en
// la portada) y sube un nivel el resto de encabezados (## -> h1, ### -> h2...)
// para conservar la jerarquía visual y los saltos de página por sección.
function promoteHeadingsForPrint(markdownContent) {
    let inCodeBlock = false;
    let titleRemoved = false;

    const lines = markdownContent.split('\n').map((line) => {
        if (CODE_FENCE_REGEX.test(line)) {
            inCodeBlock = !inCodeBlock;
            return line;
        }
        if (inCodeBlock) return line;

        if (!titleRemoved && /^# /.test(line)) {
            titleRemoved = true;
            return null;
        }
        if (/^#{2,} /.test(line)) return line.slice(1);
        return line;
    });

    return lines.filter((line) => line !== null).join('\n').replace(/^\n+/, '');
}

function normalizeDashedCodeFences(markdownContent) {
    if (!markdownContent || typeof markdownContent !== 'string') {
        return '';
    }

    return markdownContent
        .split('\n')
        .map((line) => line.replace(/^(\s*)-```/, '$1```'))
        .join('\n');
}

async function launchBrowser() {
    const isServerlessRuntime = Boolean(process.env.VERCEL || process.env.AWS_EXECUTION_ENV || process.env.AWS_REGION);

    if (isServerlessRuntime) {
        if (!puppeteerCore) {
            // eslint-disable-next-line global-require
            puppeteerCore = require('puppeteer-core');
        }
        if (!chromium) {
            // eslint-disable-next-line global-require
            chromium = require('@sparticuz/chromium');
        }

        const executablePath = await chromium.executablePath();

        return puppeteerCore.launch({
            args: chromium.args,
            defaultViewport: chromium.defaultViewport,
            executablePath,
            headless: chromium.headless
        });
    }

    if (!puppeteer) {
        // require at runtime to avoid importing native/browser binaries during build
        // where they may not be available (e.g., Vercel build step)
        // eslint-disable-next-line global-require
        puppeteer = require('puppeteer');
    }

    return puppeteer.launch({ headless: 'new' });
}

async function renderPdfBuffer({
    markdownContent,
    metadata,
    templateHtml,
    coverBase64,
    logoBase64,
    colors,
    basePath,
    browserInstance,
    outputPath
}) {
    const normalizedMarkdown = normalizeDashedCodeFences(stripLeadingFrontmatter(markdownContent));
    const documentTitle = extractTitleFromMarkdown(normalizedMarkdown) || metadata.title || 'Report Document';
    const printableMarkdown = transformCallouts(promoteHeadingsForPrint(normalizedMarkdown));
    const renderer = buildRenderer();
    const lexer = new marked.Lexer();
    const tokens = lexer.lex(printableMarkdown);
    const tocHtml = generateTOC(tokens);

    marked.setOptions({ renderer });
    let bodyHtml = marked.parse(printableMarkdown);
    bodyHtml = bodyHtml.replace(/<p>\s*\/new-page\s*<\/p>/g, '<div style="page-break-after: always;"></div>');

    if (bodyHtml.includes('window.chartInitQueue')) {
        bodyHtml += `
<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
<script>
if (window.chartInitQueue) {
    window.chartInitQueue.forEach(fn => fn());
}
</script>
`;
    }

    if (bodyHtml.includes('window.mermaidInitQueue')) {
        const mermaidThemeVariables = buildMermaidThemeVariables(colors);
        bodyHtml += `
<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>
<script>
window.__mermaidDone = false;
if (window.mermaid) {
    window.mermaid.initialize({ startOnLoad: false, securityLevel: 'loose', theme: 'base', themeVariables: ${JSON.stringify(mermaidThemeVariables)} });
}

(async function renderMermaidQueue() {
    if (window.mermaidInitQueue && window.mermaidInitQueue.length > 0) {
        for (const renderFn of window.mermaidInitQueue) {
            if (typeof renderFn === 'function') {
                await renderFn();
            }
        }
    }
    window.__mermaidDone = true;
})();
</script>
`;
    }

    const finalTemplate = applyColorOverrides(templateHtml, colors);
    const finalHtml = finalTemplate
        .replace('{{title}}', String(documentTitle))
        .replace('{{author}}', String(metadata.author || 'Author'))
        .replace('{{company}}', String(metadata.company || 'Company'))
        .replace('{{date}}', String(metadata.date || new Date().toISOString().split('T')[0]))
        .replace('{{version}}', String(metadata.version || '1.0'))
        .replace('{{toc}}', tocHtml)
        .replace('{{coverBase64}}', coverBase64 || '')
        .replace('{{content}}', absolutizeAssetPaths(bodyHtml, basePath));

    let browser = browserInstance;
    let ownBrowser = false;
    if (!browser) {
        browser = await launchBrowser();
        ownBrowser = true;
    }

    const hasMermaidDiagrams = bodyHtml.includes('window.mermaidInitQueue');
    const page = await browser.newPage();
    await page.setContent(finalHtml, { waitUntil: 'networkidle0' });

    // Esperar a que las web fonts (Poppins) estén completamente cargadas antes
    // de generar el PDF. Sin esto, el título de portada (que usa
    // `-webkit-background-clip: text` con `color: transparent`) puede renderizarse
    // con métricas de la fuente fallback —provocando recortes/desbordes— o fallar
    // el clip del degradado, dejando un rectángulo sólido en lugar del texto.
    try {
        await page.evaluate(async () => {
            if (!document.fonts) return;
            // Forzar la carga de los pesos de Poppins usados en la portada/contenido
            // para que el clip del degradado del título se aplique sobre las
            // métricas correctas (el título usa 700 a 56px).
            const faces = ['300 16px Poppins', '400 16px Poppins', '600 16px Poppins', '700 56px Poppins'];
            await Promise.all(faces.map((f) => document.fonts.load(f).catch(() => {})));
            if (document.fonts.ready) {
                await document.fonts.ready;
            }
        });
    } catch (err) {
        // No es fatal: si falla la espera, continuamos con la generación del PDF.
    }

    if (hasMermaidDiagrams) {
        await page.waitForFunction(() => window.__mermaidDone === true, { timeout: 15000 });
    }

    const headerTemplate = `
        <div style="width:100%; display:flex; justify-content:space-between; align-items:center; margin:0 50px; padding:0; font-family: 'Poppins', sans-serif;">
            <div style="font-size:10px; color:#666;"></div>
            ${logoBase64 ? `<img src="${logoBase64}" style="height:24px;" alt="Logo" />` : ''}
        </div>`;

    const pdfBuffer = await page.pdf({
        path: outputPath,
        preferCSSPageSize: true,
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate: headerTemplate,
        footerTemplate: `
            <div style="width:100%; display:flex; justify-content:space-between; align-items:center; margin:0 50px; font-family: 'Poppins', sans-serif; font-size:10px; color:#666;">
                <div style="text-align:left;">CONTENT. Confidential material for restricted use</div>
                <div style="text-align:right;">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>
            </div>`
    });

    await page.close();
    if (ownBrowser) {
        await browser.close();
    }

    return Buffer.from(pdfBuffer);
}

async function generateReportFromReadme({ readmePath, templateName = 'base_report', lang = 'en', browserInstance }) {
    if (!fs.existsSync(readmePath)) {
        throw new Error(`README not found at ${readmePath}`);
    }

    const fileContent = fs.readFileSync(readmePath, 'utf-8');
    const parsed = matter(fileContent);
    const { data, content } = parsed;

    const folderPath = path.dirname(readmePath);

    const title = extractTitleFromMarkdown(content) || process.env.REPORT_TITLE || 'Report Document';
    const author = data.author || process.env.REPORT_AUTHOR || 'Author';
    const company = data.company || process.env.REPORT_COMPANY || 'Company';
    const date = data.date || process.env.REPORT_DATE || new Date().toISOString().split('T')[0];
    const version = data.version || process.env.REPORT_VERSION || '1.0';

    const sanitizedTitle = String(title).trim().replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_\-]/g, '');
    const sanitizedVersion = String(version).trim().replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_\-\.]/g, '');
    const pdfName = `${sanitizedTitle}_${sanitizedVersion}_${lang}.pdf`;
    const outputPath = path.join(folderPath, pdfName);

    const templatePath = resolveTemplatePath(templateName);
    const templateHtml = fs.readFileSync(templatePath, 'utf-8');
    const templateDir = path.dirname(templatePath);

    const coverBase64 = resolveImageAsBase64(path.join(templateDir, 'cover.png'));
    const logoBase64 = resolveImageAsBase64(path.join(templateDir, 'header.png'));

    const buffer = await renderPdfBuffer({
        markdownContent: content,
        metadata: { title, author, company, date, version },
        templateHtml,
        coverBase64,
        logoBase64,
        basePath: folderPath,
        browserInstance,
        outputPath
    });

    return { buffer, outputPath };
}

async function generateReportFromMarkdown({
    markdown,
    author,
    company,
    templateName = 'base_report',
    version = '1.0',
    title = 'Live Preview',
    date = new Date().toISOString().split('T')[0]
}) {
    const templatePath = resolveTemplatePath(templateName);
    const templateHtml = fs.readFileSync(templatePath, 'utf-8');
    const templateDir = path.dirname(templatePath);

    const fallbackCover = resolveImageAsBase64(path.join(templateDir, 'cover.png'));
    const fallbackHeader = resolveImageAsBase64(path.join(templateDir, 'header.png'));

    return renderPdfBuffer({
        markdownContent: markdown,
        metadata: {
            title,
            author: author?.name || 'Author',
            company: company?.name || 'Company',
            date,
            version
        },
        templateHtml,
        coverBase64: company?.images?.cover || fallbackCover,
        logoBase64: company?.images?.header || fallbackHeader,
        colors: company?.colors,
        basePath: process.cwd()
    });
}

module.exports = {
    generateReportFromReadme,
    generateReportFromMarkdown,
    buildMermaidSource,
    extractTitleFromMarkdown,
    promoteHeadingsForPrint
};
