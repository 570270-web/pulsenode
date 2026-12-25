import { applySetCookies, cookieHeaderFrom, readSession, readSiteCookie, sessionCookie, siteCookie } from '../src/cookies.js';
import { rewriteCss } from '../src/css.js';
import { renderErrorPage, renderHome, renderSearch, renderSearchFailed } from '../src/pages.js';
import { isNestedDocument, requestKind } from '../src/request-kind.js';
import { hasPasswordForm, stripPasswordFields } from '../src/password-fields.js';
import { ORIGIN_AGENT_CLUSTER, isDroppedHeader } from '../src/response-headers.js';
import { fallbackTarget, isDocumentRequest } from '../src/root-fallback.js';
import { SERVICE_WORKER_PATHS, killSwitchWorker } from '../src/service-worker.js';
import { challengeMessage, isChallengePage, redirectStatus, upstreamHeaders } from '../src/upstream.js';
import { SITE_PARAM, isBlockedUrl, normalizeInputUrl, proxyPathFor, resolveUrl, targetFromProxyPath } from '../src/url.js';
import { rewriteHtml, rewriteHtmlResponse } from './html.js';
import { loadJar, saveJar } from './jar.js';
import { searchWeb } from './search.js';

/**
 * The same ProxyLab, as a Cloudflare Worker. Express cannot run on Workers,
 * but the routing, URL scheme, rewriting rules and cookie jar are shared with
 * the Node server in src/.
 */

// Every document this Worker serves goes through here — the portal, error pages
// and every proxied document — so the origin states its isolation once, in one
// place (see ORIGIN_AGENT_CLUSTER).
const html = (body, status = 200) =>
  new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'origin-agent-cluster': ORIGIN_AGENT_CLUSTER,
    },
  });

const fail = (status, message) => html(renderErrorPage(status, message), status);

const goTo = (requestUrl, path) => Response.redirect(new URL(path, requestUrl).href, 302);

/**
 * Decode bytes as the site's charset, and as UTF-8 when it names one this
 * runtime does not know.
 */
function decode(buffer, contentType) {
  const match = /charset\s*=\s*"?([\w-]+)/i.exec(String(contentType || ''));
  try {
    return new TextDecoder((match?.[1] || 'utf-8').toLowerCase()).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

async function textWithCharset(response) {
  return decode(await response.arrayBuffer(), response.headers.get('content-type'));
}

function concat(chunks) {
  const all = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return all;
}

/**
 * How much of a document is read before it is sent. A page up to this size is
 * read whole, so its markup can be checked first; a bigger one is streamed.
 * Most login pages are far below it (github.com/login is about 45 KB).
 */
const BUFFER_LIMIT = 256 * 1024;

/**
 * Read the start of a document, up to `limit` bytes.
 *
 * A document that ends inside the limit comes back as `raw` text, so a password
 * form can be answered with a redirect and a bot wall can be recognised. A
 * bigger one comes back as `stream`: what was read, then the rest of the site's
 * body, for the rewriter to pass on as it arrives, and as `head`: the same bytes
 * as text, so a password form that is already in them can still be answered
 * with a redirect. A `content-length` the site sends saves reading a document
 * that is already known to be too big; that stream has no `head`.
 */
async function readStart(response, limit) {
  if (response.headers.get('content-length') && Number(response.headers.get('content-length')) > limit) {
    return { stream: response.body };
  }
  if (!response.body) return { raw: '' };

  const type = response.headers.get('content-type');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { raw: decode(concat(chunks), type) };
    chunks.push(value);
    size += value.byteLength;
    if (size > limit) {
      // Too big to hold: the bytes already read become the head of the stream.
      return {
        head: decode(concat(chunks), type),
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
          },
          async pull(controller) {
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        }),
      };
    }
  }
}

async function proxy(request, requestUrl, env, explicitTarget) {
  const target = explicitTarget || targetFromProxyPath(requestUrl.pathname, requestUrl.search);
  if (!target) return fail(400, '주소를 해석할 수 없습니다. /_p/<base64url 오리진>/<경로> 형태여야 합니다.');
  if (isBlockedUrl(target)) return fail(403, '이 주소로는 프록시가 접근할 수 없습니다.');

  // No server memory here: the browser's own pl_sid names its jar in D1.
  const { sid, isNew } = readSession(request.headers.get('cookie'));
  // `Secure` keeps the cookies off plain http; local `wrangler dev` is http.
  const secure = requestUrl.protocol === 'https:';
  // Only a document navigation may claim "this is the site the visitor is on".
  // Sites also serve JSON/JS labelled text/html (naver does), and letting those
  // overwrite the cookie sent later root-relative requests to the wrong host.
  const isDocument = isDocumentRequest({
    secFetchDest: request.headers.get('sec-fetch-dest'),
    accept: request.headers.get('accept'),
  });
  // What the browser will do with the body decides whether it is markup.
  const requestType = requestKind(request.headers.get('sec-fetch-dest'));
  // A frame's document gets its own <base href>, see rewriteHtmlResponse.
  const nested = isNestedDocument(request.headers.get('sec-fetch-dest'));
  const withSession = (response, siteOrigin) => {
    if (!isNew && !siteOrigin) return response;
    const out = new Response(response.body, response);
    if (isNew) out.headers.append('set-cookie', sessionCookie(sid, secure));
    // Scripts in this document will call absolute paths; the cookie says where
    // they belong when a request arrives without a Referer.
    if (siteOrigin) out.headers.append('set-cookie', siteCookie(siteOrigin, secure));
    return out;
  };

  const method = request.method === 'HEAD' ? 'GET' : request.method;
  // The jar is reloaded per request: a deployed Worker has no memory between
  // requests, so D1 (or the in-memory fallback) is the source of truth. A brand
  // new session has nothing stored yet, so skip the read entirely.
  const jar = isNew ? [] : await loadJar(env, sid);
  // Its own Referer/Origin, the browser's Sec-Fetch-* headers and our jars's
  // cookies: the same rules the Node server uses (src/upstream.js).
  const headers = new Headers(
    upstreamHeaders((name) => request.headers.get(name), target, {
      cookie: cookieHeaderFrom(jar, target),
      method,
    }),
  );

  let upstream;
  try {
    upstream = await fetch(target, {
      method,
      headers,
      body: method === 'GET' ? undefined : request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? '시간 초과' : error?.message;
    return withSession(fail(502, `대상 서버에 연결하지 못했습니다 (${reason}).`));
  }

  // Capture cookies before any early return: a login redirect sets them.
  const setCookies = upstream.headers.getSetCookie?.() ?? [];
  if (applySetCookies(jar, upstream.url || target, setCookies)) {
    try {
      await saveJar(env, sid, jar);
    } catch (error) {
      console.error('[proxylab] cookie store failed:', error.message);
    }
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    const location = upstream.headers.get('location');
    const next = location && resolveUrl(target, location);
    if (!next) return withSession(fail(502, '대상 서버가 해석할 수 없는 리다이렉트를 보냈습니다.'));
    const status = redirectStatus(upstream.status);
    return withSession(Response.redirect(new URL(proxyPathFor(next), requestUrl).href, status));
  }

  const upstreamType = upstream.headers.get('content-type') || '';
  const kind = upstreamType.toLowerCase();

  if (kind.includes('text/html') || kind.includes('application/xhtml')) {
    // Sites label more than HTML as text/html: JSON (naver's /nvhaproxy) and even
    // JavaScript (naver's gnb template). What the browser asked for decides, not
    // the body: only a page gets the markup pass, and a script has to be sent as
    // JavaScript or the browser refuses to run it. These are read whole: their
    // content-type has to be replaced, and a stream cannot change a header.
    if (requestType === 'script') {
      const raw = await textWithCharset(upstream);
      return withSession(
        new Response(raw, {
          status: upstream.status,
          headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
        }),
      );
    }
    if (requestType !== 'page') {
      const raw = await textWithCharset(upstream);
      const wantsJson = /application\/json/i.test(request.headers.get('accept') || '');
      return withSession(
        new Response(raw, {
          status: upstream.status,
          headers: {
            'content-type': wantsJson ? 'application/json; charset=utf-8' : upstreamType,
            'cache-control': 'no-store',
          },
        }),
      );
    }

    const finalUrl = upstream.url || target;
    const siteOrigin = isDocument ? new URL(finalUrl).origin : null;
    // A page is read first only while it is small: a password form has to be
    // answered with a redirect, and a stream that has started cannot be taken
    // back (src/password-fields.js). A bigger page goes to the rewriter as it
    // arrives, and the rewriter removes its password inputs on the way.
    const { raw, stream, head } = await readStart(upstream, BUFFER_LIMIT);

    if (stream) {
      // A password form that is complete in the part read first is answered the
      // same way as a small page; the rest never arrives.
      if (head && hasPasswordForm(head)) {
        await stream.cancel();
        return withSession(Response.redirect(finalUrl, 302));
      }
      const source = new Response(stream, {
        status: upstream.status,
        headers: { 'content-type': upstreamType },
      });
      const rewritten = rewriteHtmlResponse(source, finalUrl, { nested, stripPasswords: true });
      return withSession(
        new Response(rewritten.body, {
          status: upstream.status,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'origin-agent-cluster': ORIGIN_AGENT_CLUSTER,
          },
        }),
        siteOrigin,
      );
    }

    if (isChallengePage(upstream.status, raw)) return withSession(fail(502, challengeMessage(target)));
    // Another site's password form is not ours to serve: the browser goes to the
    // original page, where the form belongs.
    if (hasPasswordForm(raw)) return withSession(Response.redirect(finalUrl, 302));
    return withSession(html(await rewriteHtml(stripPasswordFields(raw), finalUrl, { nested }), upstream.status), siteOrigin);
  }

  if (kind.includes('text/css')) {
    const css = rewriteCss(await textWithCharset(upstream), upstream.url || target);
    return withSession(
      new Response(css, {
        status: upstream.status,
        headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' },
      }),
    );
  }

  const passthrough = new Headers();
  upstream.headers.forEach((value, name) => {
    if (!isDroppedHeader(name)) passthrough.set(name, value);
  });
  // The site's own caching decision stands. A game's wasm and data are served
  // `immutable, max-age=…`, and replacing that with no-store made every reload
  // download the same 21 MB again. A reply that says nothing about caching is
  // still made uncacheable, as before.
  if (!passthrough.has('cache-control')) passthrough.set('cache-control', 'no-store');
  return withSession(new Response(upstream.body, { status: upstream.status, headers: passthrough }));
}

async function proxyUnknown(request, url, env) {
  const target = fallbackTarget({
    referer: request.headers.get('referer'),
    site: readSiteCookie(request.headers.get('cookie')),
    // A copied address keeps the site in ?_pl= once the /_p/ prefix is gone.
    token: url.searchParams.get(SITE_PARAM),
    pathname: url.pathname,
    search: url.search,
  });
  if (!target) return null;

  // A document has to live under /_p/, or its own relative links resolve wrong.
  if (request.method === 'GET' && isDocumentRequest({
    secFetchDest: request.headers.get('sec-fetch-dest'),
    accept: request.headers.get('accept'),
  })) {
    return Response.redirect(new URL(proxyPathFor(target), url).href, 302);
  }

  return proxy(request, url, env, target);
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === '/') return html(renderHome());
  if (path === '/favicon.ico') return new Response(null, { status: 204 });

  // A proxied site's own service worker would take over this whole origin — one
  // scope shared by every site — so the scripts are answered with a worker that
  // removes itself (src/service-worker.js).
  if (SERVICE_WORKER_PATHS.includes(path)) return killSwitchWorker();

  if (path === '/search') {
    const query = (url.searchParams.get('q') || '').trim();
    if (!query) return goTo(url, '/');

    let results = [];
    try {
      results = await searchWeb(query);
    } catch (error) {
      console.error('[proxylab] search failed:', error.message);
    }

    return html(results.length ? renderSearch(query, results) : renderSearchFailed(query));
  }

  if (path === '/namu') {
    const name = (url.searchParams.get('q') || '').trim().replace(/^\/?w\//, '');
    if (!name) return goTo(url, '/');
    // 나무위키 문서 주소는 https://namu.wiki/w/<문서명> 이다.
    return goTo(url, proxyPathFor(`https://namu.wiki/w/${encodeURIComponent(name)}`));
  }

  if (path === '/open') {
    const target = normalizeInputUrl(url.searchParams.get('url'));
    if (!target) return goTo(url, '/');
    return goTo(url, proxyPathFor(target));
  }

  if (path.startsWith('/_p/')) return proxy(request, url, env);

  if (env?.ASSETS) {
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return asset;
  }

  // Scripts in a proxied page ask for root-relative paths (`/nvhaproxy/...`).
  // Those land here, so send them to the site that page came from.
  const proxied = await proxyUnknown(request, url, env);
  if (proxied) return proxied;
  return fail(404, '페이지를 찾을 수 없습니다.');
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (error) {
      // An uncaught error becomes an opaque platform page; explain it instead.
      console.error('[proxylab] unhandled:', error?.stack || error?.message);
      return fail(502, `요청을 처리하지 못했습니다 (${error?.message || '알 수 없는 오류'}).`);
    }
  },
};
