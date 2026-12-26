const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const nunjucks = require('nunjucks');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const viewport = read('templates/layout/html5.html').match(/<meta name="viewport"[^>]+>/)?.[0];
class Loader extends nunjucks.FileSystemLoader {
    getSource(name) {
        if (name === 'layout/immersive.html') return { src: '{% block content %}{% endblock %}', path: name };
        return super.getSource(name);
    }
}
const env = new nunjucks.Environment(new Loader(path.join(root, 'templates')), { autoescape: true });
function context({ signedIn = false, canRegister = true, loginEnabled = true, page = 'homepage' } = {}) {
    const PRIV = { PRIV_USER_PROFILE: 'profile', PRIV_REGISTER_USER: 'register' };
    return {
        page_name: page, PRIV,
        handler: { csrfToken: 'fixture', user: { _id: signedIn ? 4 : 0,
            hasPriv: (priv) => priv === PRIV.PRIV_USER_PROFILE ? signedIn : priv === PRIV.PRIV_REGISTER_USER && canRegister } },
        model: { system: { get: (key) => key === 'server.login' && loginEnabled } },
        _: (label) => label === 'Sign Up' ? '注册' : label,
        url: (name) => ({ user_register: '/register', user_login: '/login' })[name],
    };
}
const header = (options) => env.render('partials/header_mobile.html', context(options));

test('the site omits the phone denial layer and permits viewport zoom', () => {
    assert.doesNotMatch(read('index.ts'), /mobile-access|applyMobileAccess/);
    assert.match(viewport, /width=device-width/);
    assert.match(viewport, /initial-scale=1/);
    assert.doesNotMatch(viewport, /maximum-scale|user-scalable\s*=\s*(?:no|0)/i);
});

test('an eligible phone guest gets a direct registration link alongside the main menu', () => {
    for (const page of ['homepage', 'homework_main', 'problem_detail']) {
        const html = header({ page });
        assert.equal((html.match(/oi33-mobile-signup/g) || []).length, 1);
        assert.match(html, /<a\b(?=[^>]*oi33-mobile-signup)(?=[^>]*href="\/register")[^>]*>\s*注册\s*<\/a>/);
        assert.match(html, /aria-label="打开主导航"[^>]*aria-controls="menu"/);
        assert.match(html, /oi33-mobile-brand/);
    }
});

test('mobile registration follows account and server permissions and does not link back to itself', () => {
    for (const options of [{ signedIn: true }, { canRegister: false }, { loginEnabled: false },
        { page: 'user_register' }, { page: 'user_register_with_code' }, { page: 'user_register_mail_sent' }]) {
        const html = header(options);
        assert.doesNotMatch(html, /oi33-mobile-signup|href="\/register"/);
        assert.match(html, /header__hamburger/);
    }
});

if (process.env.OI33_LAYOUT_TEST === '1') test('phone guests can tap registration without opening the menu or scrolling sideways', async () => {
    const { chromium } = require('playwright');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
        const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 320, height: 640 } });
        const css = read('node_modules/@hydrooj/ui-default/public/theme-4.58.4.css') + '\n' + read('frontend/oi33-design-system.css');
        await page.route('**/*', async (route) => {
            const url = new URL(route.request().url());
            if (url.hostname !== 'mobile.test' || !route.request().isNavigationRequest()) return route.abort();
            const register = url.pathname === '/register';
            const view = register ? env.render('user_register.html', context({ page: 'user_register' })) : header();
            await route.fulfill({ contentType: 'text/html; charset=utf-8',
                body: `<!doctype html><html class="hasjs page--${register ? 'user_register' : 'homepage'}"><head>${viewport}<style>${css}</style></head><body>${view}</body></html>` });
        });
        for (const width of [320, 390, 600]) {
            await page.setViewportSize({ width, height: 760 });
            await page.goto('http://mobile.test/');
            const [brand, signup, menu] = await Promise.all(['.oi33-mobile-brand', '.oi33-mobile-signup', '.header__hamburger']
                .map((selector) => page.locator(selector).boundingBox()));
            assert.ok(brand && signup && menu && brand.x >= 0 && brand.x + brand.width <= signup.x
                && signup.x + signup.width <= menu.x && menu.x + menu.width <= width, `header fits ${width}px`);
            assert.ok(signup.height >= 36 && signup.width >= 44 && menu.height >= 44 && menu.width >= 44);
            assert.ok(Math.abs(signup.y + signup.height / 2 - (brand.y + brand.height / 2)) <= 4, 'header stays on one line');
            await Promise.all([page.waitForURL('http://mobile.test/register'), page.locator('.oi33-mobile-signup').tap()]);
            assert.ok(await page.locator('input[type=email][name=mail]').isVisible());
            assert.ok(await page.locator('input[type=submit]').isVisible());
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `form fits ${width}px`);
            await page.evaluate(() => document.documentElement.classList.add('theme--dark'));
            const contrast = await page.locator('input[type=submit]').evaluate((button) => {
                const style = getComputedStyle(button);
                const luminance = (color) => {
                    const [r, g, b] = color.match(/\d+/g).map((n) => Number(n) / 255)
                        .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
                    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
                };
                const bg = luminance(style.backgroundColor);
                const fg = luminance(style.webkitTextFillColor);
                return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
            });
            assert.ok(contrast >= 4.5, 'dark mode keeps the primary button legible');
        }
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto('http://mobile.test/');
        assert.ok(await page.locator('.header--mobile').isHidden(), 'desktop navigation stays separate');
    } finally {
        await browser.close();
    }
});
