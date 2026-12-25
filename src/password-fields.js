/**
 * Password forms never come from us.
 *
 * Safe Browsing reads another product's login form on a domain that is not that
 * product's own as social engineering, and this origin was listed for it. Two
 * rules keep that signal away, and both runtimes apply them (src/proxy.js on
 * Node, worker/index.js on the Worker):
 *
 * 1. A page with a password form is not rendered here at all: the browser is
 *    sent to the original URL, where the form belongs to its own site. On the
 *    Worker this needs the page in hand: a document up to BUFFER_LIMIT bytes is
 *    read whole, and a bigger one is checked on the part read before streaming
 *    starts. A form that is not complete there is left to rule 2.
 * 2. A password field that still reaches the rewriter (a page too big to read
 *    first, a form built by script, a frame) is removed, so our markup never
 *    shows one.
 */

/** `<input type=password>`, quoted or not; an unquoted value ends at space, `/` or `>`. */
const PASSWORD_INPUT = /<input\b[^>]*\btype\s*=\s*(?:"password"|'password'|password(?=[\s/>]))/i;
const PASSWORD_INPUT_ALL = new RegExp(PASSWORD_INPUT.source, 'gi');

/** A form and everything in it; non-greedy, so one form per match. */
const FORM_BLOCK = /<form\b[\s\S]*?<\/form\s*>/gi;

/**
 * Does this markup contain a password form, that is a <form> with a password
 * input inside it? A bare password input outside a form is not a form.
 */
export function hasPasswordForm(html) {
  const text = String(html || '');
  if (!text.toLowerCase().includes('password')) return false;
  for (const match of text.matchAll(FORM_BLOCK)) {
    if (PASSWORD_INPUT.test(match[0])) return true;
  }
  return false;
}

/** The same markup with every password form and every leftover password input gone. */
export function stripPasswordFields(html) {
  const text = String(html || '');
  if (!text.toLowerCase().includes('password')) return text;
  return text
    .replace(FORM_BLOCK, (block) => (PASSWORD_INPUT.test(block) ? '' : block))
    .replace(PASSWORD_INPUT_ALL, '');
}
