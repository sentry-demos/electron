const Sentry = require('./sentry-renderer');
window.Sentry = Sentry;

const { ipcRenderer } = require('electron');
const { crash } = global.process || {};
const postEventStream = require('./sseStream');

// ─── Scope setup ────────────────────────────────────────────────────
const CUSTOMER_TYPES = ['small-plan', 'medium-plan', 'large-plan', 'enterprise'];
const customerType = CUSTOMER_TYPES[Math.floor(Math.random() * CUSTOMER_TYPES.length)];
Sentry.getCurrentScope().setTag('customerType', customerType);
Sentry.getGlobalScope().setAttributes({ customerType });

// ─── Backend config ──────────────────────────────────────────────────
const BACKEND_URL = process.env.BACKEND_URL || 'https://flask.empower-plant.com';
const AGENT_URL   = process.env.AGENT_URL   || 'https://agent.empower-plant.com';

// Derive backendType from URL for scope tagging
const backendType = ['flask','express','spring-boot','aspnetcore','laravel','ruby-on-rails']
  .find(b => BACKEND_URL.includes(b)) || 'flask';
Sentry.getCurrentScope().setTag('backendType', backendType);
Sentry.getGlobalScope().setAttributes({ backendType });

// ─── User context ────────────────────────────────────────────────────
const userEmail = `${Math.random().toString(36).slice(2, 5)}@example.com`;
Sentry.setUser({ email: userEmail });
Sentry.getCurrentScope().setTag('user.email', userEmail);

// ─── Fetch interceptor — adds scope context as headers to all backend calls ─
const _nativeFetch = window.fetch.bind(window);
window.fetch = async function(...args) {
  const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
  const isSentryIngest = /ingest\..*sentry\.io/.test(url);
  if (!isSentryIngest) {
    const options = args[1] || {};
    args[1] = { ...options, headers: { ...options.headers, customerType, email: userEmail } };
  }
  return _nativeFetch.apply(window, args);
};

// ─── Products — populated at runtime from the backend ───────────────
let PRODUCTS = [];

const EMPLOYEES = [
  { name: 'Jane Schmidt',  role: 'CEO',                img: '../assets/jane-schmidt.jpg',  bio: 'Jane is also an environmentalist. She brings her own mug for take-away coffee and uses public transportation whenever possible.' },
  { name: 'Lily Chan',     role: 'Software Engineer',  img: '../assets/lily-chan.jpg',      bio: 'Lily believes that taking care of plants helps people care about themselves and their surroundings.' },
  { name: 'Keith Ryan',    role: 'Product Manager',    img: '../assets/keith-ryan.jpg',     bio: 'Keith is an avid rock climber with a specific passion for bouldering.' },
  { name: 'Mason Kim',     role: 'Sales',              img: '../assets/mason-kim.jpg',      bio: 'Fun fact: Mason will eat his vegetables, but he has no idea that cashews grow on trees.' },
  { name: 'Emma Garcia',   role: 'Engineer',           img: '../assets/emma-garcia.jpg',    bio: 'Every day Emma speaks with users near and far to help them buy, replace, use, and fix Empower Plant products.' },
  { name: 'Noah Miller',   role: 'Marketing',          img: '../assets/noah-miller.jpg',    bio: 'Most days Noah is wearing company swag. His kids are priority #1.' },
];

// ─── Utilities ───────────────────────────────────────────────────────
function busySleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {}
}

// ─── Cart state ──────────────────────────────────────────────────────
let cart = { items: [], quantities: {}, total: 0 };

function countItemsInCart() {
  return Object.values(cart.quantities).reduce((a, b) => a + b, 0);
}

function addToCart(product) {
  return Sentry.startSpan({ name: 'items_added_to_cart', op: 'function' }, (span) => {
    if (cart.quantities[product.id]) {
      cart.quantities[product.id]++;
    } else {
      cart.items.push(product);
      cart.quantities[product.id] = 1;
    }
    cart.total += product.price;
    const itemsInCart = countItemsInCart();
    span.setAttributes({ customerType, items_in_cart: itemsInCart });
    Sentry.metrics.distribution('items_in_cart', itemsInCart);
    Sentry.metrics.count('cart.add', 1, { attributes: { source: 'cart', product_id: product.id } });
    updateCartBadge();
    if (document.getElementById('page-cart').classList.contains('page--active')) {
      renderCart();
    }
  });
}

function removeFromCart(product) {
  if (!cart.quantities[product.id]) return;
  cart.quantities[product.id]--;
  cart.total -= product.price;
  if (cart.quantities[product.id] === 0) {
    delete cart.quantities[product.id];
    cart.items = cart.items.filter(i => i.id !== product.id);
  }
  Sentry.metrics.distribution('items_in_cart', countItemsInCart());
  Sentry.metrics.count('cart.remove', 1, { attributes: { product_id: product.id } });
  updateCartBadge();
  renderCart();
}

function updateCartBadge() {
  const total = cart.total;
  const badge = document.getElementById('cart-nav-label');
  if (badge) {
    badge.textContent = total > 0 ? `Cart ($${total}.00)` : 'Cart';
  }
}

// ─── Router ──────────────────────────────────────────────────────────
function showPage(pageId) {
  const leaving = document.querySelector('.page.page--active');
  if (leaving && leaving.id === 'page-agent' && pageId !== 'agent') _leaveAgentPage();
  document.querySelectorAll('.page').forEach(p => p.classList.remove('page--active'));
  const target = document.getElementById('page-' + pageId);
  if (target) target.classList.add('page--active');
  document.querySelectorAll('.nav-links a[data-page]').forEach(a => {
    a.classList.toggle('nav-link--active', a.dataset.page === pageId);
  });
  window.scrollTo(0, 0);
}

// ─── Render: Products page ────────────────────────────────────────────
function renderProducts() {
  const list = document.getElementById('products-list');
  if (!list) return;
  list.innerHTML = '<p style="padding:2rem">Loading products…</p>';

  Sentry.startSpan({ name: 'products.load', op: 'pageload', forceTransaction: true }, async () => {
    try {
      // Parallel tracing calls — mirrors React app's Products.jsx pattern
      const t0 = Date.now();
      const [productsRes] = await Promise.all([
        fetch(`${BACKEND_URL}/products`),
        fetch(`${BACKEND_URL}/api`).catch(() => {}),
        fetch(`${BACKEND_URL}/organization`).catch(() => {}),
        fetch(`${BACKEND_URL}/connect`).catch(() => {}),
      ]);

      const loadDuration = Date.now() - t0;
      Sentry.metrics.distribution('request.duration', loadDuration, { unit: 'millisecond', tags: { endpoint: '/products' } });
      Sentry.metrics.distribution('products.load_duration', loadDuration, { unit: 'millisecond' });

      if (!productsRes.ok) {
        Sentry.withScope((scope) => {
          scope.setContext('err', { status: productsRes.status, statusText: productsRes.statusText });
          Sentry.captureException(new Error(`Products API error: ${productsRes.status}`));
        });
        list.innerHTML = '<p style="padding:2rem;color:red">Unable to load products. Is the backend running?</p>';
        return;
      }

      const data = await productsRes.json();
      window.PRODUCTS = PRODUCTS = data.slice(0, 4).map(p => ({
        id: p.id,
        title: p.title,
        price: p.price,
        img: p.imgcropped || p.img,
        description: p.description,
        reviews: p.reviews || [],
      }));

      list.innerHTML = PRODUCTS.map((product, idx) => {
        const avg = product.reviews.length
          ? (product.reviews.reduce((a, b) => a + b.rating, 0) / product.reviews.length).toFixed(1)
          : '0.0';
        const stars = [1,2,3,4,5].map(i =>
          `<span class="star">${i <= Math.round(Number(avg)) ? '&#9733;' : '&#9734;'}</span>`
        ).join('');

        return `
          <li>
            <div class="product-card-inner">
              <img src="${product.img}" alt="${product.title}" />
              <div>
                <h2>${product.title}</h2>
                <p class="product-description">${product.description}</p>
              </div>
              <button class="sentry-unmask" onclick="addToCart(PRODUCTS[${idx}])">
                Add to cart — $${product.price.toFixed(2)}
              </button>
              <p class="product-stars">${stars} (${product.reviews.length})</p>
            </div>
          </li>`;
      }).join('');

    } catch (err) {
      Sentry.captureException(err);
      list.innerHTML = '<p style="padding:2rem;color:red">Unable to load products. Is the backend running?</p>';
    }
  });
}

// ─── Render: About page ───────────────────────────────────────────────
function renderAbout() {
  const list = document.getElementById('employee-list');
  if (!list) return;
  Sentry.startSpan({ name: 'about.load', op: 'pageload', forceTransaction: true }, async () => {
    // Deliberate CPU-blocking sleep — mirrors the React app's About busy_sleep
    busySleep(Math.floor(Math.random() * 25) + 100);

    // Parallel tracing calls — mirrors React app's About.jsx pattern
    await Promise.all([
      fetch(`${BACKEND_URL}/api`).catch(() => {}),
      fetch(`${BACKEND_URL}/organization`).catch(() => {}),
      fetch(`${BACKEND_URL}/connect`).catch(() => {}),
    ]);

    list.innerHTML = EMPLOYEES.map(e => `
      <li>
        <img src="${e.img}" alt="${e.name}" />
        <h5>${e.name}</h5>
        <p class="employee-role">${e.role}</p>
      </li>`
    ).join('');
  });
}

// ─── Render: Cart page ────────────────────────────────────────────────
function renderCart() {
  const container = document.getElementById('cart-contents');
  if (!container) return;

  if (cart.items.length === 0) {
    container.innerHTML = '<p>Your cart is empty. <a href="#" onclick="showPage(\'products\');return false;">Browse products</a></p>';
    return;
  }

  const rows = cart.items.map(item => {
    const qty = cart.quantities[item.id];
    return `
      <li class="cart-item">
        <img src="${item.img}" alt="${item.title}" />
        <h4>${item.title}</h4>
        <p>$${item.price}.00</p>
        <div class="quantity-adjust">
          <button onclick="removeFromCart(PRODUCTS.find(p => p.id === ${item.id}))">–</button>
          <span>${qty}</span>
          <button onclick="addToCart(PRODUCTS.find(p => p.id === ${item.id}))">+</button>
        </div>
        <p>$${item.price * qty}.00</p>
      </li>`;
  }).join('');

  container.innerHTML = `
    <ul class="cart-list">${rows}</ul>
    <h3 class="cart-subtotal sentry-unmask">Cart Subtotal: $${cart.total}.00</h3>
    <button onclick="showPage('checkout')">Proceed to checkout</button>`;
}

// ─── Checkout ─────────────────────────────────────────────────────────
function submitCheckout(event) {
  event.preventDefault();
  const btn = event.target.querySelector('[type=submit]');
  btn.disabled = true;
  btn.value = 'Processing…';

  Sentry.startSpan({ name: 'checkout_submit', forceTransaction: true }, async (span) => {
    const itemsInCart = countItemsInCart();
    span.setAttribute('checkout_submit.click', 1);
    span.setAttribute('checkout_submit.num_items', itemsInCart);
    span.setAttribute('checkout_submit.order_total', cart.total);

    Sentry.metrics.count('checkout_submit.click', 1);
    Sentry.metrics.distribution('checkout_submit.num_items', itemsInCart);
    Sentry.metrics.distribution('checkout_submit.order_total', cart.total);

    const formEl = event.target;
    const formData = {
      email:     formEl.elements['email'].value,
      firstName: formEl.elements['firstName'].value,
      lastName:  formEl.elements['lastName'].value,
      address:   formEl.elements['address'].value,
      city:      formEl.elements['city'].value,
      country:   formEl.elements['country'].value,
      state:     formEl.elements['state'].value,
      zipCode:   formEl.elements['zipCode'].value,
      promoCode: formEl.elements['promoCode'].value,
      subscribe: formEl.elements['subscribe'].checked,
    };

    try {
      const res = await Sentry.startSpan({ name: 'checkout.post', op: 'http.client' }, () =>
        fetch(`${BACKEND_URL}/checkout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cart: { items: cart.items, quantities: cart.quantities, total: cart.total },
            form: formData,
            validate_inventory: 'true',
          }),
        })
      );

      const result = await res.json();
      span.setAttribute('checkout_submit.status', res.status);

      if (!res.ok || result.status === 'failed') {
        throw new Error(`Checkout failed: ${(result.out_of_stock || []).join(', ') || res.status}`);
      }

      span.setAttribute('checkout_submit.success', 1);
      Sentry.metrics.count('checkout_submit.success', 1);
      Sentry.logger.info('Checkout completed successfully', { total: cart.total, items: itemsInCart });

      cart = { items: [], quantities: {}, total: 0 };
      updateCartBadge();
      try { Sentry.getReplay().flush(); } catch (_) {}
      showPage('complete');

    } catch (err) {
      span.setAttribute('checkout_submit.error', 1);
      span.setAttribute('checkout_submit.status', 500);
      Sentry.metrics.count('checkout_submit.error', 1);
      Sentry.metrics.gauge('checkout_submit.status', 500);
      Sentry.logger.error('Checkout failed', { error: err.message, total: cart.total, items: itemsInCart });
      Sentry.withScope((scope) => {
        scope.setContext('checkout', { items: itemsInCart, total: cart.total });
        Sentry.captureException(err);
      });
      btn.disabled = false;
      btn.value = 'Complete order';
      const errMsg = document.getElementById('promo-message');
      if (errMsg) { errMsg.textContent = `Order failed: ${err.message}`; errMsg.style.color = 'red'; }
    }
  });
}

function applyPromoCode() {
  const input = document.getElementById('promoCode');
  const msg = document.getElementById('promo-message');
  if (!input.value.trim()) { msg.textContent = 'Please enter a promo code.'; msg.style.color = 'red'; return; }

  Sentry.startSpan({ op: 'http.client', name: 'handleApplyPromoCode' }, async () => {
    msg.textContent = 'Applying…';
    try {
      const res = await fetch(`${BACKEND_URL}/apply-promo-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: input.value }),
      });
      const data = await res.json();
      Sentry.metrics.distribution('request.duration', 0, { unit: 'millisecond', tags: { endpoint: '/apply-promo-code' } });

      if (res.ok && data.success) {
        const { percent_discount, max_dollar_savings } = data.promo_code;
        msg.textContent = `Promo applied! ${percent_discount}% off (up to $${max_dollar_savings})`;
        msg.style.color = 'green';
        Sentry.logger.info('Promo code applied', { code: input.value, discount: percent_discount });
      } else {
        const code = data.error?.code;
        msg.textContent = code === 'expired' ? 'Promo code has expired.' : 'Invalid promo code.';
        msg.style.color = 'red';
        Sentry.logger.warn('Promo code rejected', { code: input.value, reason: code });
      }
    } catch (err) {
      msg.textContent = 'Unable to apply promo code.';
      msg.style.color = 'red';
      Sentry.captureException(err);
    }
  });
}

// ─── Footer newsletter ────────────────────────────────────────────────
function subscribeNewsletter(event) {
  event.preventDefault();
  const input = document.getElementById('footer-email');
  const msg = document.getElementById('subscribe-message');
  if (!input.value) return;
  Sentry.withScope((scope) => {
    scope.setContext('newsletter', { email: input.value });
    msg.textContent = 'You have successfully subscribed!';
    Sentry.logger.info('Newsletter subscription', { email: input.value });
  });
}

// ─── Errors page — demo functions ────────────────────────────────────

function notAFunctionError() {
  const onlineStatus = navigator.onLine ? 'online' : 'offline';
  Sentry.getCurrentScope().setTag('onlineStatus', onlineStatus);
  Sentry.logger.info('notAFunctionError triggered', { onlineStatus });
  Sentry.metrics.count('demo.error.triggered', 1, { tags: { errorType: 'typeError' } });
  var someArray = [{ func: function() {} }];
  someArray[1].func();
}

function referenceError() {
  const onlineStatus = navigator.onLine ? 'online' : 'offline';
  Sentry.getCurrentScope().setTag('onlineStatus', onlineStatus);
  Sentry.logger.info('referenceError triggered', { onlineStatus });
  Sentry.metrics.count('demo.error.triggered', 1, { tags: { errorType: 'referenceError' } });
  console.log(undefinedVariable); // eslint-disable-line no-undef
}

function rangeError() {
  const onlineStatus = navigator.onLine ? 'online' : 'offline';
  Sentry.getCurrentScope().setTag('onlineStatus', onlineStatus);
  Sentry.logger.info('rangeError triggered', { onlineStatus });
  Sentry.metrics.count('demo.error.triggered', 1, { tags: { errorType: 'rangeError' } });
  Sentry.setContext('rangeError', { parameter: 0, validRange: '1–100' });
  throw new RangeError('Parameter must be between 1 and 100');
}

function syntaxError() {
  const onlineStatus = navigator.onLine ? 'online' : 'offline';
  Sentry.getCurrentScope().setTag('onlineStatus', onlineStatus);
  Sentry.logger.info('syntaxError triggered', { onlineStatus });
  Sentry.metrics.count('demo.error.triggered', 1, { tags: { errorType: 'syntaxError' } });
  eval('foo bar'); // eslint-disable-line no-eval
}

function crashMain()          { Sentry.logger.warn('Native crash — main');          ipcRenderer.send('demo.crash'); }
function errorMain()          { Sentry.logger.info('JS error — main');              ipcRenderer.send('demo.error'); }
function referenceErrorMain() { Sentry.logger.info('ReferenceError — main');        ipcRenderer.send('demo.referenceError'); }
function rangeErrorMain()     { Sentry.logger.info('RangeError — main');            ipcRenderer.send('demo.rangeError'); }

function errorRenderer() {
  Sentry.logger.error('Unhandled error — renderer');
  Sentry.metrics.count('demo.error.triggered', 1, { tags: { errorType: 'rendererError' } });
  throw new Error('Error in renderer process');
}

function addToCartJsError() {
  Sentry.logger.info('addToCartJsError triggered');
  Sentry.metrics.count('demo.error.triggered', 1, { tags: { errorType: 'addToCartError' } });
  let inventory = undefined;
  const stock = inventory[0]; // TypeError: Cannot read properties of undefined
  return stock;
}

window.crashRenderer = crash;

function slowOperation() {
  return Sentry.startSpan({ name: 'slow_renderer_task', op: 'task' }, async () => {
    const start = Date.now();
    const end = start + 200;
    while (Date.now() < end) {}
    const duration = Date.now() - start;
    Sentry.logger.info('Slow renderer task completed');
    Sentry.metrics.distribution('demo.task.duration', duration, { unit: 'millisecond', tags: { task: 'slow_renderer_task' } });
  });
}

function nPlusOneRequests() {
  Sentry.logger.warn('Starting N+1 requests demo');
  Sentry.metrics.count('demo.nplusone.triggered', 1);
  return Sentry.startSpan({ name: 'n_plus_one_requests', op: 'http.client', forceTransaction: true }, async () => {
    const spans = Array.from({ length: 20 }, (_, i) =>
      Sentry.startInactiveSpan({ name: `fetch product ${i + 1}`, op: 'http.client' })
    );
    const results = await Promise.all(
      spans.map((span, i) =>
        fetch(`https://jsonplaceholder.typicode.com/todos/${i + 1}`)
          .then(r => r.json())
          .finally(() => span.end())
      )
    );
    Sentry.metrics.gauge('demo.nplusone.items_fetched', results.length);
    Sentry.logger.info('N+1 requests completed', { count: results.length });
  });
}

function showFeedbackDialog() {
  const eventId = sessionStorage.getItem('lastErrorEventId') || Sentry.lastEventId();
  if (eventId) {
    Sentry.showReportDialog({ eventId });
  } else {
    const id = Sentry.captureMessage('User opened feedback dialog');
    Sentry.showReportDialog({ eventId: id });
  }
}

// ─── AI Chat Widget ───────────────────────────────────────────────────
// A streaming conversation with the agent, ported from the React app's
// ChatWidget (sentry-demos/empower @ 53a2483b). The agent orchestrates three
// specialists and streams status / token / widget / pills frames back over SSE;
// this folds those frames into a transcript.
//
// It is a page of its own (#page-agent), reached from the hero. The session
// starts when the page is entered and ends when it is left, by any route.

// Was 15s, which is fine for a two-question form but not for a conversation —
// a user reading a product list and deciding what to add would blow through it
// and end the session span mid-chat. The timer is also suspended while a turn
// is in flight, since a slow product fetch is not user inactivity.
const CHAT_SESSION_INACTIVITY_TIMEOUT_MS = 120000;

const GREETING =
  'Hi, I can help you find plants and get them into your cart. Ask me anything.';

// Shown before the first turn. After that the agent sends pills itself.
const INITIAL_PILLS = [
  { id: 'chat-pill-show-products', label: 'Show me plants under $200' },
];

// Extra starters for the empty state, which has room for a row of tiles.
// Client-side and free-text on purpose: the agent's own pills drive the
// reproducible demo path and keep their chat-pill-* ids for TDA, so these use a
// chat-starter-* prefix. Each one opens one of the agent's failure scenarios:
// orders leads to the ghost cancel, returns to the context snowball. Cancelling
// is deliberately not a starter — the orders list offers it as a follow-up.
const FULL_VIEW_STARTERS = [
  { id: 'chat-starter-orders', label: 'Show my recent orders' },
  { id: 'chat-starter-returns', label: 'What is your return policy?' },
];

// Blurbs for the card-shaped pills in the empty state. Client-side
// because the server sends {id, label} — the label is the prompt that gets
// submitted, and padding the SSE payload with presentation copy would make the
// protocol about layout.
const CARD_BLURBS = {
  'chat-pill-show-products': 'Search the catalogue by price, light or care level.',
  'chat-pill-add-all': 'Put what you are looking at into the cart.',
  'chat-pill-checkout': 'Review the order and the prefilled details.',
  'chat-pill-apply-coupon': 'Try a promo code against the order.',
  'chat-pill-purchase': 'Place the order and get a confirmation.',
  'chat-pill-cancel-order': 'Cancel an order and get a refund.',
  'chat-starter-orders': 'See what you have ordered and where it is.',
  'chat-starter-returns': 'How returns and refunds work.',
};

// Statuses are whatever flask stores, so an unknown one still renders, just
// without a colour of its own.
const ORDER_STATUS_LABELS = {
  processing: 'Processing',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancel_requested: 'Cancel requested',
  cancelled: 'Cancelled',
};

const CHECKOUT_FIELDS = [
  { name: 'email', label: 'Email', mask: true },
  { name: 'firstName', label: 'First name', mask: true },
  { name: 'lastName', label: 'Last name', mask: true },
  { name: 'address', label: 'Address', mask: true },
  { name: 'city', label: 'City', mask: true },
  { name: 'zipCode', label: 'ZIP', mask: true },
  { name: 'promoCode', label: 'Promo code', mask: false },
];

// Same check as the React CheckoutForm — under TDA the fields start empty so the
// synthetic driver types into them and the replay looks like a real customer.
const seTdaPrefixRegex = /[^-]+-tda-[^-]+-/;

let _msgIdCounter = 0;
const _genMsgId = () => `msg-${Date.now()}-${++_msgIdCounter}`;
const _genConvId = () => `conv-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

let chatState = {
  messages: [],
  pills: INITIAL_PILLS,
  isStreaming: false,
  chatSpan: null,
  conversationId: null,
  typingSpan: null,
  typingTimeout: null,
  inactivityTimeout: null,
  conversationStarted: false,
  abort: null,
  // Armed from the Errors page rather than a URL param: Electron has no address
  // bar, so the operator-facing triggers are buttons. One-shot — consumed by
  // the next turn's request, the same way the React widget reads the page URL
  // fresh on every turn.
  errorFlags: { validate_plant_advice: false, validate_plant_info: false },
};

// Live refs for the turn currently streaming, so tokens can be appended to an
// existing bubble instead of re-rendering the transcript on every delta.
let _botBubbleEl = null;
let _botMessageId = null;

// ─── DOM helpers ──────────────────────────────────────────────────────
function _el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function _messagesContainer() {
  return document.getElementById('chat-full-messages');
}

// Scroll the transcript, not the document: scrollIntoView walks up and scrolls
// every scrollable ancestor including the window, which drags the whole page
// down on each new message.
function _scrollChatToBottom() {
  const container = _messagesContainer();
  if (container) container.scrollTop = container.scrollHeight;
}

// ─── Card renderers ───────────────────────────────────────────────────
function _cardProducts(data) {
  const products = (data && data.products) || [];
  if (products.length === 0) {
    const empty = _el('div', 'chat-widget-card');
    empty.appendChild(_el('p', 'chat-widget-empty sentry-unmask', 'No products matched that.'));
    return empty;
  }

  const card = _el('div', 'chat-widget-card chat-products-card');
  const list = _el('ul', 'chat-product-list');

  products.forEach(product => {
    const item = _el('li', 'chat-product');

    const img = _el('img', 'chat-product-img sentry-block');
    img.src = product.imgcropped || product.img;
    img.alt = product.title;

    const body = _el('div', 'chat-product-body');
    body.appendChild(_el('span', 'chat-product-title', product.title));
    body.appendChild(_el('span', 'chat-product-price sentry-unmask', `$${product.price}.00`));

    const add = _el('button', 'chat-product-add sentry-unmask', 'Add');
    add.type = 'button';
    add.id = `chat-add-product-${product.id}`;
    add.disabled = chatState.isStreaming;
    add.addEventListener('click', () => {
      Sentry.metrics.count('chat.cart.add', 1, {
        attributes: { source: 'chat_product_list', product_id: product.id },
      });
      sendChatText(`Add ${product.title} to my cart`);
    });

    item.appendChild(img);
    item.appendChild(body);
    item.appendChild(add);
    list.appendChild(item);
  });

  card.appendChild(list);
  return card;
}

function _cardCart(data) {
  const cart = data && data.cart;
  if (!cart || !cart.items || cart.items.length === 0) {
    const empty = _el('div', 'chat-widget-card');
    empty.appendChild(_el('p', 'chat-widget-empty sentry-unmask', 'Your cart is empty.'));
    return empty;
  }

  const card = _el('div', 'chat-widget-card');
  card.id = 'chat-cart';
  const list = _el('ul', 'chat-cart-list');

  cart.items.forEach(item => {
    // Quantities come back from JSON, so the keys are strings.
    const quantity = (cart.quantities && cart.quantities[String(item.id)]) || 0;
    const row = _el('li', 'chat-cart-item');

    const img = _el('img', 'chat-product-img sentry-block');
    img.src = item.imgcropped || item.img;
    img.alt = item.title;

    const body = _el('div', 'chat-product-body');
    body.appendChild(_el('span', 'chat-product-title', item.title));
    body.appendChild(_el('span', 'chat-product-price sentry-unmask', `${quantity} × $${item.price}.00`));

    row.appendChild(img);
    row.appendChild(body);
    row.appendChild(_el('span', 'chat-cart-line-total sentry-unmask', `$${item.price * quantity}.00`));
    list.appendChild(row);
  });

  const subtotal = _el('div', 'chat-cart-subtotal');
  subtotal.appendChild(_el('span', 'sentry-unmask', 'Subtotal'));
  const total = _el('span', 'sentry-unmask', `$${cart.total}.00`);
  total.id = 'chat-cart-total';
  subtotal.appendChild(total);

  card.appendChild(list);
  card.appendChild(subtotal);

  if (data.promo) {
    card.appendChild(_el('div', 'chat-cart-promo sentry-unmask',
      `Promo ${data.promo.code} applied — ${data.promo.percent_discount}% off`));
  }
  return card;
}

function _cardCheckout(data, msg) {
  const card = _el('div', 'chat-widget-card');
  card.id = 'chat-checkout';
  card.appendChild(_el('span', 'chat-checkout-title sentry-unmask', 'Checkout'));

  // The agent prefills this server-side and owns the values it sends to
  // /checkout. The inputs are editable so Session Replay shows a real form
  // being filled — edits are local only, as in the React widget.
  const se = sessionStorage.getItem('se');
  const blankForTda = se && seTdaPrefixRegex.test(se);
  if (!msg.formValues) {
    msg.formValues = CHECKOUT_FIELDS.reduce((acc, field) => {
      acc[field.name] = blankForTda ? '' : ((data.form && data.form[field.name]) || '');
      return acc;
    }, {});
  }

  const fields = _el('div', 'chat-checkout-fields');
  CHECKOUT_FIELDS.forEach(field => {
    const label = _el('label', 'chat-checkout-field');
    label.appendChild(_el('span', 'chat-checkout-label sentry-unmask', field.label));

    const input = _el('input', `chat-checkout-input ${field.mask ? 'sentry-block' : 'sentry-unmask'}`);
    input.type = 'text';
    input.id = `chat-checkout-${field.name}`;
    input.value = msg.formValues[field.name];
    // Kept on the message so a full re-render doesn't wipe what the
    // customer typed.
    input.addEventListener('input', e => { msg.formValues[field.name] = e.target.value; });

    label.appendChild(input);
    fields.appendChild(label);
  });
  card.appendChild(fields);

  if (data.cart) {
    const subtotal = _el('div', 'chat-cart-subtotal');
    subtotal.appendChild(_el('span', 'sentry-unmask', 'Order total'));
    subtotal.appendChild(_el('span', 'sentry-unmask', `$${data.cart.total}.00`));
    card.appendChild(subtotal);
  }
  return card;
}

function _cardConfirmation(orderTotal, itemCount) {
  const card = _el('div', 'chat-widget-card chat-confirmation');
  card.id = 'chat-confirmation';
  card.appendChild(_el('span', 'chat-confirmation-title sentry-unmask', 'Order placed'));
  card.appendChild(_el('p', 'chat-confirmation-body sentry-unmask',
    `${itemCount} item${itemCount === 1 ? '' : 's'} · $${orderTotal}.00`));
  return card;
}

// The point of the coupon and purchase failures is that the customer sees the
// real backend message, so this renders whatever the agent forwarded rather
// than flattening it into "something went wrong".
function _cardError(message, code) {
  const card = _el('div', 'chat-widget-card chat-error');
  card.id = 'chat-error';
  card.appendChild(_el('span', 'chat-error-title sentry-unmask', 'Something went wrong'));
  card.appendChild(_el('p', 'chat-error-message', message || 'Unknown error'));
  if (code) card.appendChild(_el('span', 'chat-error-code', String(code)));
  return card;
}

function _orderStatus(status) {
  const badge = _el('span', 'chat-order-status sentry-unmask',
    ORDER_STATUS_LABELS[status] || String(status).replace(/_/g, ' '));
  badge.dataset.status = status;
  return badge;
}

// flask serialises timestamps as RFC 1123 in GMT, e.g. "Mon, 19 Oct 2026
// 09:03:00 GMT". Formatted in UTC so the date doesn't shift with the viewer.
function _formatOrderDate(created) {
  const date = new Date(created);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  });
}

// From list_orders. The first step of the ghost-cancel scenario: the pill it
// leads to cancels order 445.
function _cardOrders(orders) {
  const card = _el('div', 'chat-widget-card');
  card.id = 'chat-orders';
  const header = _el('div', 'chat-orders-header');
  header.appendChild(_el('span', 'chat-confirmation-title sentry-unmask', 'Your orders'));
  header.appendChild(_el('span', 'chat-orders-count sentry-unmask',
    `${orders.length} ${orders.length === 1 ? 'order' : 'orders'}`));
  card.appendChild(header);

  const list = _el('ul', 'chat-orders-list');
  orders.forEach(order => {
    const item = _el('li', 'chat-orders-item');
    const top = _el('div', 'chat-orders-top');
    top.appendChild(_el('span', 'chat-orders-id sentry-unmask', `Order #${order.id}`));
    top.appendChild(_orderStatus(order.status));
    item.appendChild(top);

    const placed = _formatOrderDate(order.created);
    if (placed) item.appendChild(_el('span', 'chat-orders-date sentry-unmask', `Placed ${placed}`));

    const bottom = _el('div', 'chat-orders-bottom');
    const lines = _el('ul', 'chat-orders-items');
    String(order.items || '').split(', ').forEach(line => {
      lines.appendChild(_el('li', 'sentry-unmask', line));
    });
    bottom.appendChild(lines);
    bottom.appendChild(_el('span', 'chat-orders-total sentry-unmask', `$${order.total}.00`));
    item.appendChild(bottom);
    list.appendChild(item);
  });
  card.appendChild(list);
  return card;
}

// From get_order_status and cancel_order. Rendered from whatever the tool
// handed the model, so a cancellation whose refund timed out shows here exactly
// as the model saw it — still cancel_requested, which is the ghost: the agent
// tells the customer it is being cancelled and no tool error is recorded.
function _cardOrder(data) {
  if (!data.order) return _cardError(data.message || 'Order unavailable.');
  const { order } = data;
  const card = _el('div', 'chat-widget-card');
  card.id = 'chat-order';
  const header = _el('div', 'chat-orders-header');
  header.appendChild(_el('span', 'chat-confirmation-title sentry-unmask', `Order #${order.id}`));
  header.appendChild(_orderStatus(order.status));
  card.appendChild(header);
  card.appendChild(_el('p', 'chat-confirmation-body sentry-unmask',
    `${order.items} · $${order.total}.00`));
  if (!data.ok) card.appendChild(_el('p', 'chat-confirmation-body sentry-unmask', data.message));
  return card;
}

// From search_policies. A title and an excerpt only: the tool hands the model
// the whole ~160KB help-centre export (the context snowball, visible as input
// tokens on the next gen_ai.chat span), but none of that comes to the browser.
function _cardPolicy(data) {
  const card = _el('div', 'chat-widget-card');
  card.id = 'chat-policy';
  card.appendChild(_el('span', 'chat-confirmation-title sentry-unmask', data.title));
  card.appendChild(_el('p', 'chat-confirmation-body sentry-unmask', data.excerpt));
  return card;
}

function _renderWidget(msg) {
  const { type, data } = msg.widget;
  if (type === 'products') return _cardProducts(data);
  if (type === 'cart') return _cardCart(data);
  if (type === 'checkout') {
    if (data.error) return _cardError(data.error);
    return _cardCheckout(data, msg);
  }
  if (type === 'promo') {
    // Applying a coupon is expected to fail in the demo (SAVE20 is seeded
    // expired, so Flask returns 410). Show the backend's own wording.
    if (data.ok) {
      const card = _el('div', 'chat-widget-card');
      card.id = 'chat-promo-applied';
      card.appendChild(_el('span', 'chat-confirmation-title sentry-unmask', `Promo ${data.code} applied`));
      if (data.promo) {
        card.appendChild(_el('p', 'chat-confirmation-body sentry-unmask',
          `${data.promo.percent_discount}% off, up to $${data.promo.max_dollar_savings}`));
      }
      return card;
    }
    return _cardError(data.message, data.error_code);
  }
  if (type === 'confirmation') {
    if (data.ok) return _cardConfirmation(data.order_total, data.item_count);
    return _cardError(data.message, data.status);
  }
  if (type === 'orders') {
    if (!data.orders || data.orders.length === 0) return _cardError('No orders found.');
    return _cardOrders(data.orders);
  }
  if (type === 'order') return _cardOrder(data);
  if (type === 'policy') return _cardPolicy(data);
  if (type === 'error') return _cardError(data.message, data.code);
  return null;
}

// ─── Transcript rendering ─────────────────────────────────────────────
// Which agent produced the thing below it. Rendered above cards and prose
// rather than inside them, so it reads as a label on the output and survives in
// the transcript after the ticker for that turn is gone. data-agent carries the
// id (manager / plant / shopping / plant_expert), which is also how the Sentry
// projects are split.
function _agentBadgeRow(agent) {
  if (!agent) return null;
  const row = _el('div', 'message bot-message chat-agent-row');
  const badge = _el('div', 'chat-agent-badge sentry-unmask');
  badge.dataset.agent = agent.id;
  const mark = _el('span', 'chat-agent-badge-mark');
  mark.setAttribute('aria-hidden', 'true');
  badge.appendChild(mark);
  badge.appendChild(document.createTextNode(`${agent.name} ran`));
  row.appendChild(badge);
  return row;
}

// One message -> the element(s) it occupies, recorded on the message so an
// in-flight turn can find and mutate them without re-rendering the transcript.
function _renderMessage(msg) {
  const nodes = [];

  if (msg.type === 'typing') {
    const row = _el('div', 'message bot-message');
    const indicator = _el('div', 'typing-indicator');
    indicator.appendChild(_el('span'));
    indicator.appendChild(_el('span'));
    indicator.appendChild(_el('span'));
    row.appendChild(indicator);
    nodes.push(row);

  } else if (msg.type === 'status') {
    const row = _el('div', 'message bot-message');
    const status = _el('div', 'chat-status');
    if (msg.agent) status.dataset.agent = msg.agent.id;
    status.appendChild(_el('span', 'chat-status-dot'));
    if (msg.agent) status.appendChild(_el('span', 'chat-status-agent sentry-unmask', msg.agent.name));
    status.appendChild(_el('span', 'chat-status-label', msg.text));
    row.appendChild(status);
    nodes.push(row);

  } else if (msg.type === 'widget') {
    const badge = _agentBadgeRow(msg.agent);
    if (badge) nodes.push(badge);
    const row = _el('div', 'message bot-message');
    const card = _renderWidget(msg);
    if (card) row.appendChild(card);
    nodes.push(row);

  } else {
    if (msg.type === 'bot') {
      const badge = _agentBadgeRow(msg.agent);
      if (badge) nodes.push(badge);
    }
    const row = _el('div', `message ${msg.type === 'bot' ? 'bot-message' : 'user-message'}`);
    const bubble = _el('div', 'message-bubble');
    _setBubbleText(bubble, msg.text || '');
    row.appendChild(bubble);
    msg.bubbleEl = bubble;
    nodes.push(row);
  }

  msg.nodes = nodes;
  return nodes;
}

// Newlines become <br>, without letting agent prose be parsed as HTML.
function _setBubbleText(bubble, text) {
  bubble.textContent = '';
  const lines = String(text).split('\n');
  lines.forEach((line, index) => {
    bubble.appendChild(document.createTextNode(line));
    if (index < lines.length - 1) bubble.appendChild(document.createElement('br'));
  });
}

function _appendMessage(msg) {
  chatState.messages.push(msg);
  const container = _messagesContainer();
  if (container) _renderMessage(msg).forEach(node => container.appendChild(node));
  _scrollChatToBottom();
  return msg;
}

function _removeMessage(msg) {
  const index = chatState.messages.indexOf(msg);
  if (index !== -1) chatState.messages.splice(index, 1);
  (msg.nodes || []).forEach(node => node.remove());
}

// Drop the spinner and ticker rows. Both are placeholders for work in progress,
// so anything that produces real output clears them first.
function _clearTransient() {
  chatState.messages
    .filter(m => m.type === 'typing' || m.type === 'status')
    .forEach(_removeMessage);
}

// Full rebuild. Only used when a session starts — an in-flight turn mutates
// elements in place instead.
function _renderAllMessages() {
  const container = _messagesContainer();
  if (!container) return;
  container.innerHTML = '';
  chatState.messages.forEach(msg => {
    _renderMessage(msg).forEach(node => container.appendChild(node));
  });
  _scrollChatToBottom();
}

// ─── Pills ────────────────────────────────────────────────────────────
function _pillButton(pill, variant) {
  const button = _el('button', variant === 'cards' ? 'chat-pill-card sentry-unmask' : 'chat-pill sentry-unmask');
  button.type = 'button';
  button.id = pill.id;
  button.disabled = chatState.isStreaming;

  if (variant === 'cards') {
    button.appendChild(_el('span', 'chat-pill-card-label', pill.label));
    if (CARD_BLURBS[pill.id]) {
      button.appendChild(_el('span', 'chat-pill-card-blurb', CARD_BLURBS[pill.id]));
    }
  } else {
    button.textContent = pill.label;
  }

  button.addEventListener('click', () => selectChatPill(pill));
  return button;
}

function _fillPills(container, pills, variant) {
  if (!container) return;
  container.innerHTML = '';
  pills.forEach(pill => container.appendChild(_pillButton(pill, variant)));
}

function _renderPills() {
  _fillPills(document.getElementById('chat-full-pills'), chatState.pills, 'chips');
  // The empty state has room for tiles, so it also offers the free-text
  // starters.
  _fillPills(
    document.getElementById('chat-full-intro-pills'),
    chatState.pills.concat(FULL_VIEW_STARTERS),
    'cards'
  );
}

function _setPills(pills) {
  chatState.pills = pills || [];
  _renderPills();
}

// The greeting is seeded by startSession, so "has the customer said anything
// yet" is what decides between the empty state and the transcript.
function _updateFullViewShell() {
  const started = chatState.messages.some(m => m.type === 'user');
  const intro = document.getElementById('chat-full-intro');
  const transcript = document.getElementById('chat-full-messages');
  const composerPills = document.getElementById('chat-full-pills');
  if (intro) intro.style.display = started ? 'none' : 'flex';
  if (transcript) transcript.style.display = started ? 'flex' : 'none';
  if (composerPills) composerPills.style.display = started ? 'flex' : 'none';
}

// ─── Streaming state ──────────────────────────────────────────────────
function _setStreaming(streaming) {
  chatState.isStreaming = streaming;
  const input = document.getElementById('chat-full-message-input');
  const button = document.getElementById('chat-full-send-button');
  if (input) input.placeholder = streaming ? 'Thinking…' : 'Ask me anything...';
  if (button) button.disabled = streaming;
  document.querySelectorAll('.chat-pill, .chat-pill-card, .chat-product-add')
    .forEach(el => { el.disabled = streaming; });
}

function _startInactivityTimer() {
  if (chatState.inactivityTimeout) clearTimeout(chatState.inactivityTimeout);
  if (!chatState.chatSpan) return;
  chatState.inactivityTimeout = setTimeout(
    () => endChatSession('inactivity_timeout'),
    CHAT_SESSION_INACTIVITY_TIMEOUT_MS
  );
}

function _endTypingSpan() {
  if (chatState.typingSpan) { chatState.typingSpan.end(); chatState.typingSpan = null; }
  if (chatState.typingTimeout) { clearTimeout(chatState.typingTimeout); chatState.typingTimeout = null; }
}

// The demo triggers are armed from the Errors page and named after the agent's
// own params, so they don't stand out in its span attributes.
function _chatUrl() {
  const params = new URLSearchParams();
  if (chatState.errorFlags.validate_plant_advice) params.set('validate_plant_advice', 'true');
  if (chatState.errorFlags.validate_plant_info) params.set('validate_plant_info', 'true');
  // One-shot: the next turn is a normal one unless the operator arms it again.
  chatState.errorFlags = { validate_plant_advice: false, validate_plant_info: false };
  const query = params.toString();
  return `${AGENT_URL}/api/v1/chat${query ? `?${query}` : ''}`;
}

// ─── One turn ─────────────────────────────────────────────────────────
async function runChatTurn(message) {
  const controller = new AbortController();
  chatState.abort = controller;
  _setStreaming(true);
  _setPills([]);

  // Suspend the inactivity timer for the duration of the turn: a slow product
  // fetch is not user inactivity.
  if (chatState.inactivityTimeout) {
    clearTimeout(chatState.inactivityTimeout);
    chatState.inactivityTimeout = null;
  }

  _appendMessage({ type: 'user', text: message, id: _genMsgId() });
  _updateFullViewShell();
  const typing = _appendMessage({ type: 'typing', id: _genMsgId() });

  // One chat.turn span per turn, under the session span.
  const turnSpan = chatState.chatSpan
    ? Sentry.withActiveSpan(chatState.chatSpan, () =>
        Sentry.startInactiveSpan({ op: 'chat.turn', name: 'Chat Turn' }))
    : null;
  if (turnSpan) turnSpan.setAttribute('chat.message', message);

  _botBubbleEl = null;
  _botMessageId = null;

  // Assistant prose streams in as deltas; keep appending to one bubble.
  const appendToken = text => {
    _clearTransient();
    if (_botMessageId) {
      const existing = chatState.messages.find(m => m.id === _botMessageId);
      if (existing) {
        existing.text += text;
        if (_botBubbleEl) _setBubbleText(_botBubbleEl, existing.text);
        _scrollChatToBottom();
        return;
      }
    }
    _botMessageId = _genMsgId();
    const msg = _appendMessage({ type: 'bot', text, id: _botMessageId });
    _botBubbleEl = msg.bubbleEl;
  };

  const onEvent = ({ event, data }) => {
    if (event === 'status') {
      _botMessageId = null;
      _botBubbleEl = null;
      _clearTransient();
      _appendMessage({ type: 'status', text: data.label, agent: data.agent, id: _genMsgId() });
      if (turnSpan) {
        turnSpan.setAttribute(`chat.tool.${data.tool}`, true);
        if (data.agent) turnSpan.setAttribute(`chat.agent.${data.agent.id}`, true);
      }

    } else if (event === 'token') {
      appendToken(data.text);

    } else if (event === 'message_end') {
      // Close the current bubble so the next assistant message starts its own,
      // rather than running on from this one. Badge it on the way out: the
      // agent that wrote it is only known now, and by design — the orchestrator
      // writes most replies, but after a handoff the prose is the expert's.
      const finishedId = _botMessageId;
      _botMessageId = null;
      _botBubbleEl = null;
      if (finishedId && data.agent) {
        const finished = chatState.messages.find(m => m.id === finishedId);
        if (finished && !finished.agent) {
          finished.agent = data.agent;
          const badge = _agentBadgeRow(data.agent);
          const firstNode = finished.nodes && finished.nodes[0];
          if (badge && firstNode && firstNode.parentNode) {
            firstNode.parentNode.insertBefore(badge, firstNode);
            finished.nodes.unshift(badge);
            // The badge goes *above* the bubble, so the transcript just grew
            // by its height without the bubble moving. Without this the last
            // line of every reply sits clipped below the fold.
            _scrollChatToBottom();
          }
        }
      }

    } else if (event === 'agent_end') {
      // `ran: false` means the orchestrator asked for a second specialist in one
      // turn and was refused, so the ticker it put up is claiming work that
      // never happened. Nothing else retires it — a refusal produces no card and
      // no prose of its own.
      if (!data.ran) {
        chatState.messages
          .filter(m => m.type === 'status' && m.agent && data.agent && m.agent.id === data.agent.id)
          .forEach(_removeMessage);
      }
      if (turnSpan && data.agent) {
        turnSpan.setAttribute(`chat.agent.${data.agent.id}.ran`, !!data.ran);
      }

    } else if (event === 'widget') {
      _botMessageId = null;
      _botBubbleEl = null;
      _clearTransient();
      _appendMessage({
        type: 'widget',
        widget: { type: data.type, data: data.data },
        agent: data.agent,
        id: _genMsgId(),
      });

    } else if (event === 'pills') {
      _setPills(data.pills || []);

    } else if (event === 'error') {
      if (turnSpan) turnSpan.setAttribute('chat.turn.error', data.code || 'unknown');
      Sentry.captureMessage(`Chat turn failed: ${data.message}`, 'error');
    }
  };

  try {
    await postEventStream(_chatUrl(), {
      headers: { 'x-conversation-id': chatState.conversationId },
      body: { message },
      signal: controller.signal,
      onEvent,
    });
  } catch (error) {
    if (error.name !== 'AbortError') {
      Sentry.captureException(error);
      _clearTransient();
      _appendMessage({
        type: 'widget',
        widget: { type: 'error', data: { message: error.message } },
        id: _genMsgId(),
      });
      _setPills(INITIAL_PILLS);
    }
  } finally {
    // Drop any leftover placeholder so a turn never ends mid-spinner.
    _clearTransient();
    if (typing && chatState.messages.indexOf(typing) !== -1) _removeMessage(typing);
    if (turnSpan) turnSpan.end();
    chatState.abort = null;
    _setStreaming(false);
    // Clearing the ticker above changes the transcript height one last time.
    _scrollChatToBottom();
    _startInactivityTimer();
  }
}

function sendChatText(message) {
  if (!message || !message.trim() || chatState.isStreaming) return;

  if (chatState.chatSpan) {
    Sentry.withActiveSpan(chatState.chatSpan, () => {
      Sentry.metrics.count('chat.message_sent', 1);
      if (!chatState.conversationStarted) {
        chatState.conversationStarted = true;
        Sentry.metrics.count('chat.conversation_started', 1);
      }
    });
  }

  runChatTurn(message);
}

function selectChatPill(pill) {
  _endTypingSpan();
  if (chatState.chatSpan) {
    Sentry.withActiveSpan(chatState.chatSpan, () => {
      Sentry.startSpan({ op: 'ui.action.click', name: `Chat Pill: ${pill.label}` }, span => {
        span.setAttribute('chat.pill.id', pill.id);
      });
    });
  }
  sendChatText(pill.label);
}

function sendChatMessage(event) {
  if (event) event.preventDefault();
  const input = document.getElementById('chat-full-message-input');
  if (!input || !input.value.trim()) return;

  _endTypingSpan();
  if (chatState.chatSpan) {
    Sentry.withActiveSpan(chatState.chatSpan, () => {
      Sentry.startSpan({ op: 'ui.action.click', name: 'Send Message' }, () => {});
    });
  }

  const message = input.value;
  input.value = '';
  sendChatText(message);
}

// ─── Session lifecycle ────────────────────────────────────────────────
function endChatSession(reason) {
  reason = reason || 'unknown';
  _endTypingSpan();
  if (chatState.inactivityTimeout) { clearTimeout(chatState.inactivityTimeout); chatState.inactivityTimeout = null; }
  if (chatState.abort) { chatState.abort.abort(); chatState.abort = null; }

  Sentry.setConversationId(null);
  if (chatState.chatSpan) {
    const isTimeout = reason === 'inactivity_timeout';
    Sentry.withActiveSpan(chatState.chatSpan, () => {
      Sentry.startSpan({ op: isTimeout ? 'mark' : 'ui.action', name: `Session End: ${reason}` }, () => {});
    });
    chatState.chatSpan.end();
    chatState.chatSpan = null;
  }
}

// Everything a new conversation needs.
function startChatSession() {
  chatState.conversationStarted = false;
  chatState.conversationId = _genConvId();
  Sentry.setConversationId(chatState.conversationId);
  Sentry.startNewTrace(() => {
    chatState.chatSpan = Sentry.startInactiveSpan({
      op: 'ui.interaction.chat',
      name: 'AI Agent Chat Session',
      forceTransaction: true,
    });
    Sentry.metrics.count('chat.open', 1);
  });

  chatState.messages = [{ type: 'bot', text: GREETING, id: _genMsgId() }];
  _renderAllMessages();
  _setPills(INITIAL_PILLS);
  _setStreaming(false);
  _updateFullViewShell();
  _startInactivityTimer();
}

// ─── Agent page ───────────────────────────────────────────────────────
// `source` names the entry point. Only the hero button passes one, and like
// React it counts an extra chat.open for it on top of the one the session start
// records, so hero traffic can be told apart from other entries.
function openFullView(source) {
  if (source) Sentry.metrics.count('chat.open', 1, { attributes: { source } });
  showPage('agent');
  // Hides the footer, which lives outside the routed pages — its newsletter
  // signup would be a second call to action under the composer.
  document.body.classList.add('agent-full-view');
  startChatSession();
  const input = document.getElementById('chat-full-message-input');
  if (input) input.focus({ preventScroll: true });
}

// Called by showPage whenever the agent page is left, whether by the rail's
// Store button or a nav link — React gets the same from unmounting the widget.
function _leaveAgentPage() {
  endChatSession('exit_full_view');
  document.body.classList.remove('agent-full-view');
}

function exitFullView() {
  showPage('home');
}

function newChatConversation() {
  endChatSession('new_conversation');
  startChatSession();
}

// ─── Typing telemetry ─────────────────────────────────────────────────
function chatInputChanged() {
  if (!chatState.chatSpan) return;
  if (!chatState.typingSpan) {
    Sentry.withActiveSpan(chatState.chatSpan, () => {
      chatState.typingSpan = Sentry.startInactiveSpan({ op: 'ui.action', name: 'User Typing' });
    });
  }
  if (chatState.typingTimeout) clearTimeout(chatState.typingTimeout);
  chatState.typingTimeout = setTimeout(() => {
    if (chatState.typingSpan) { chatState.typingSpan.end(); chatState.typingSpan = null; }
  }, 1000);
}

function chatInputFocused() {
  if (!chatState.chatSpan) return;
  Sentry.withActiveSpan(chatState.chatSpan, () => {
    Sentry.startSpan({ op: 'ui.action', name: 'Focus Chat Input' }, () => {});
  });
}

// ─── Operator-facing failure triggers (Errors page) ───────────────────
// The React app arms these with ?agent_advice_error / ?agent_info_error on the
// page URL. Electron has no address bar, so they are buttons — each arms the
// flag for the next chat turn only.
// `outcome` differs per flag and is not a detail we get to choose: both flags
// live in the agent's get_plant_basic_info tool, but at different depths.
// validate_plant_advice raises in _invoke_plant_advice above its own try, so it
// escapes the tool and fails the whole turn; validate_plant_info raises inside
// get_plant_basic_info, which that try wraps, so it comes back to the model as
// a string and the model answers around it. Saying "watch Sentry, not the chat"
// for both would be wrong for the first and overpromise for the second.
function _armAgentError(flag, label, prompt, outcome) {
  chatState.errorFlags[flag] = true;
  const status = document.getElementById('agent-error-status');
  if (status) {
    // Name the prompt too: the tool only runs if the message routes to its
    // agent, so an arbitrary question can leave the flag looking inert.
    status.textContent =
      `Armed: ${label} will fail on the next chat turn. Open the agent from Home ` +
      `(Ask our plant agent) and ask ` +
      `"${prompt}". ${outcome}`;
    status.style.display = 'block';
  }
  Sentry.metrics.count('chat.error_armed', 1, { attributes: { flag } });
}

function armAgentAdviceError() {
  _armAgentError(
    'validate_plant_advice',
    'the plant advice lookup',
    'Recommend a plant for a dark bedroom',
    'The turn fails: the chat shows an error card and the exception lands in Sentry.'
  );
}

function armAgentInfoError() {
  _armAgentError(
    'validate_plant_info',
    'the plant info lookup',
    'Tell me about the snake plant',
    'The agent catches this one and still answers, so the chat looks healthy — ' +
      'the failed tool call is visible on the turn in Sentry.'
  );
}

// ─── Online / offline IPC ─────────────────────────────────────────────
const updateOnlineStatus = () => {
  ipcRenderer.send('online-status-changed', navigator.onLine ? 'online' : 'offline');
};
window.addEventListener('online',  updateOnlineStatus);
window.addEventListener('offline', updateOnlineStatus);
updateOnlineStatus();

// ─── Nav height ───────────────────────────────────────────────────────
// The nav is position:fixed, so nothing in the flow knows how tall it is, and
// it changes height at the 768px breakpoint. Publish it as --nav-height so the
// agent page sizes against the real value, not a guess.
document.addEventListener('DOMContentLoaded', () => {
  const nav = document.getElementById('top-nav');
  if (!nav) return;
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--nav-height', `${nav.offsetHeight}px`);
  }).observe(nav);
});

// ─── App version info ─────────────────────────────────────────────────
const versions = {
  chrome:   process.versions.chrome,
  electron: process.versions.electron,
  node:     process.versions.node,
};

// ─── Expose to window for HTML inline event handlers ──────────────────
Object.assign(window, {
  showPage, renderProducts, renderAbout, renderCart,
  addToCart, removeFromCart,
  submitCheckout, applyPromoCode, subscribeNewsletter,
  notAFunctionError, referenceError, rangeError, syntaxError,
  errorMain, errorRenderer, referenceErrorMain, rangeErrorMain,
  crashMain,
  addToCartJsError, slowOperation, nPlusOneRequests,
  showFeedbackDialog,
  sendChatMessage, chatInputChanged, chatInputFocused, endChatSession,
  openFullView, exitFullView, newChatConversation,
  armAgentAdviceError, armAgentInfoError,
});
