import { normalizeYorubaText } from './utils/normalizeYoruba.js';
import {
    ensureWorkTitleAvailable,
    getCorpusSlug,
    getWorkSaveErrorMessage,
    saveCorpusText
} from './services/corpusService.js';

function trackEvent(eventName, params = {}) {
    if (typeof window.gtag === 'function') {
        window.gtag('event', eventName, params);
    }
}

const isLocalDevelopment = ['localhost', '127.0.0.1'].includes(window.location.hostname);
const BACKEND_API_BASE_URL = isLocalDevelopment
    ? 'http://localhost:3000/api'
    : 'https://gleanword.onrender.com/api';
let activeR2ComicPdfCleanup = null;
let activeR2ComicPdfCleanupPromise = Promise.resolve();
let activeR2ComicPdfNavigate = null;
let r2ComicReaderSessionId = 0;
const R2_COMIC_URL_CACHE_PREFIX = 'r2-comic-pdf-url:';
const R2_COMIC_PAGE_DB_NAME = 'gleanword-r2-comic-pages';
const R2_COMIC_PAGE_STORE_NAME = 'pages';
const R2_COMIC_PAGE_CACHE_LIMIT = 20;
let r2ComicPageDbPromise;

function openR2ComicPageDb() {
    if (!r2ComicPageDbPromise) {
        r2ComicPageDbPromise = new Promise((resolve, reject) => {
            const request = indexedDB.open(R2_COMIC_PAGE_DB_NAME, 1);
            request.onupgradeneeded = () => {
                request.result.createObjectStore(R2_COMIC_PAGE_STORE_NAME, { keyPath: 'key' });
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error('Could not open the comic page cache.'));
        });
    }

    return r2ComicPageDbPromise;
}

async function getCachedR2ComicPage(workId, pageNumber) {
    const database = await openR2ComicPageDb();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction(R2_COMIC_PAGE_STORE_NAME, 'readwrite');
        const store = transaction.objectStore(R2_COMIC_PAGE_STORE_NAME);
        const request = store.get(`${workId}:${pageNumber}`);
        let record = null;
        request.onsuccess = () => {
            record = request.result || null;
            if (record) {
                record.lastAccessed = Date.now();
                store.put(record);
            }
        };
        transaction.oncomplete = () => resolve(record);
        transaction.onerror = () => reject(transaction.error || new Error('Could not read the comic page cache.'));
        transaction.onabort = () => reject(transaction.error || new Error('Could not read the comic page cache.'));
    });
}

async function cacheR2ComicPage(workId, pageNumber, blob, cssWidth, cssHeight) {
    const database = await openR2ComicPageDb();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction(R2_COMIC_PAGE_STORE_NAME, 'readwrite');
        const store = transaction.objectStore(R2_COMIC_PAGE_STORE_NAME);
        store.put({
            key: `${workId}:${pageNumber}`,
            workId,
            pageNumber,
            blob,
            cssWidth,
            cssHeight,
            lastAccessed: Date.now()
        });
        const request = store.getAll();
        request.onsuccess = () => {
            const oldestPages = request.result
                .sort((left, right) => left.lastAccessed - right.lastAccessed)
                .slice(0, Math.max(0, request.result.length - R2_COMIC_PAGE_CACHE_LIMIT));
            oldestPages.forEach(page => store.delete(page.key));
        };
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error('Could not save the comic page cache.'));
        transaction.onabort = () => reject(transaction.error || new Error('Could not save the comic page cache.'));
    });
}

async function clearR2ComicPageCache() {
    const database = await openR2ComicPageDb();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction(R2_COMIC_PAGE_STORE_NAME, 'readwrite');
        transaction.objectStore(R2_COMIC_PAGE_STORE_NAME).clear();
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error('Could not clear the comic page cache.'));
        transaction.onabort = () => reject(transaction.error || new Error('Could not clear the comic page cache.'));
    });
}

function clearR2ComicSignedUrlCache() {
    try {
        for (let index = sessionStorage.length - 1; index >= 0; index--) {
            const key = sessionStorage.key(index);
            if (key?.startsWith(R2_COMIC_URL_CACHE_PREFIX)) sessionStorage.removeItem(key);
        }
    } catch (error) {
        console.error('Could not clear the cached comic PDF URLs:', error);
    }
}

function invalidateR2ComicReaderSession() {
    const sessionId = ++r2ComicReaderSessionId;
    const cleanup = activeR2ComicPdfCleanup;
    activeR2ComicPdfCleanup = null;
    activeR2ComicPdfNavigate = null;
    if (cleanup) {
        activeR2ComicPdfCleanupPromise = Promise.resolve()
            .then(() => cleanup())
            .catch(error => {
                console.error('Could not release the active R2 comic PDF reader:', error);
            });
    }
    return { sessionId, cleanupPromise: activeR2ComicPdfCleanupPromise };
}

function canvasToR2ComicPageBlob(canvas) {
    return new Promise((resolve, reject) => {
        canvas.toBlob(blob => {
            if (blob) {
                resolve(blob);
                return;
            }
            canvas.toBlob(jpegBlob => {
                if (jpegBlob) resolve(jpegBlob);
                else reject(new Error('Could not encode the rendered comic page.'));
            }, 'image/jpeg', 0.82);
        }, 'image/webp', 0.82);
    });
}

async function readBackendApiResponse(response, requestLabel) {
    const contentType = response.headers.get('content-type') || '';
    const isJson = contentType.toLowerCase().includes('application/json');
    if (!response.ok && !isJson) {
        const responseText = await response.text();
        const message = responseText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        throw new Error(
            `${requestLabel} failed (HTTP ${response.status} ${response.statusText})` +
            `${message ? `: ${message.slice(0, 240)}` : ': the server returned a non-JSON response.'}`
        );
    }

    if (!isJson) {
        const responseText = await response.text();
        const message = responseText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        throw new Error(
            `${requestLabel} failed (HTTP ${response.status} ${response.statusText})` +
            `${message ? `: ${message.slice(0, 240)}` : ': the server returned a non-JSON response.'}`
        );
    }

    let result;
    try {
        result = await response.json();
    } catch {
        throw new Error(`${requestLabel} failed (HTTP ${response.status} ${response.statusText}): the server returned invalid JSON.`);
    }

    if (!response.ok) {
        throw new Error(result.error || `${requestLabel} failed (HTTP ${response.status} ${response.statusText}).`);
    }
    return result;
}

const WORK_CATEGORY_VALUES = ['novel', 'grammar', 'literature', 'poetry', 'comic'];
let currentAuthorWorks = [];

export async function handleTextSubmission(
    supabaseClient,
    rawTitle,
    rawAuthor,
    rawCategory,
    rawContent,
    rawDescription = '',
    rawCoverUrl = '',
    accessType = 'free',
    price = 0,
    authorId = null
) {
    try {
        const title = normalizeYorubaText(rawTitle);
        const author = normalizeYorubaText(rawAuthor);
        const content = normalizeYorubaText(rawContent);
        const description = normalizeYorubaText(rawDescription);
        const category = rawCategory;
        const cover_url = rawCoverUrl.trim();

        const savedRecord = await saveCorpusText(supabaseClient, {
            title,
            author,
            content,
            category,
            description,
            cover_url,
            access_type: accessType,
            price: price,
            status: 'pending',
            author_id: authorId
        });
        trackEvent('submit_work', {
            work_id: savedRecord.id,
            work_title: title,
            category
        });
        return savedRecord;

    } catch (error) {
        console.error('Error processing text in novel.js:', error.message);
        throw error;
    }
}

let currentPendingEmail = "";

const SUPABASE_URL = 'https://bvdcddrjhxoqaslivqiu.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_ipYUkqRL10LZr_99aq4hGw_LRas0xUY';

const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
    }
});
const savedReaderFontSize = Number(localStorage.getItem('gleanword_font_size'));
let currentFontSize = Number.isInteger(savedReaderFontSize) &&
    savedReaderFontSize >= 8 && savedReaderFontSize <= 28
    ? savedReaderFontSize
    : 16;
let activeCategory = 'all';
let currentReadingLayout = localStorage.getItem('gleanword_reading_layout') === 'vertical'
    ? 'vertical'
    : 'horizontal';

const themeToggleBtn = document.getElementById('theme-toggle');
const catalogView = document.getElementById('catalog-view');
const readerView = document.getElementById('reader-view');
const booksGrid = document.getElementById('books-grid');
const backToCatalogBtn = document.getElementById('back-to-catalog');
const navHome = document.getElementById('nav-home');
const categoryBtns = document.querySelectorAll('.nav-btn');
const bookSearchInput = document.getElementById('book-search-input');
const bookSearchClearBtn = document.getElementById('book-search-clear');
const searchStatus = document.getElementById('search-status');

const savedBookIds = new Set();
let loadedWorks = [];
let loadedUserPurchases = [];
let loadedUserId = null;
let currentSearchTerm = '';
let searchFilterTimer = null;
let searchAnalyticsTimer = null;
let searchRevision = 0;
let lastTrackedSearchRevision = -1;

function normalizeSearchText(value) {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

function filterWorksBySearch(works, searchTerm) {
    const query = normalizeSearchText(searchTerm);
    if (!query) return works;

    return works.filter((work) => [
        work.title,
        work.author,
        work.author_name,
        work.category,
        work.genre
    ].some((value) => normalizeSearchText(value).includes(query)));
}

function renderSearchStatus(searchTerm, resultCount) {
    if (!searchStatus) return;
    searchStatus.replaceChildren();

    if (!normalizeSearchText(searchTerm)) {
        searchStatus.hidden = true;
        return;
    }

    searchStatus.hidden = false;
    const message = document.createElement('span');
    const trimmedSearch = String(searchTerm).trim();
    message.textContent = `Showing ${resultCount} ${resultCount === 1 ? 'result' : 'results'} for "${trimmedSearch}"`;

    const clearButton = document.createElement('button');
    clearButton.type = 'button';
    clearButton.className = 'search-clear-link';
    clearButton.textContent = 'Clear search';
    clearButton.addEventListener('click', clearBookSearch);

    searchStatus.append(message, clearButton);
}

function renderCurrentFeed() {
    const filteredWorks = filterWorksBySearch(loadedWorks, currentSearchTerm);
    renderSearchStatus(currentSearchTerm, filteredWorks.length);
    renderBooksGrid(filteredWorks);
}

function logSearchEvent(revision) {
    if (revision !== searchRevision || lastTrackedSearchRevision === revision) return;
    const searchTerm = currentSearchTerm.trim();
    if (!normalizeSearchText(searchTerm)) return;

    trackEvent('search', {
        search_term: searchTerm,
        results_count: filterWorksBySearch(loadedWorks, searchTerm).length
    });
    lastTrackedSearchRevision = revision;
    clearTimeout(searchAnalyticsTimer);
}

function updateBookSearch(immediate = false) {
    currentSearchTerm = bookSearchInput?.value || '';
    if (bookSearchClearBtn) bookSearchClearBtn.hidden = !currentSearchTerm;

    searchRevision++;
    const revision = searchRevision;
    clearTimeout(searchFilterTimer);
    clearTimeout(searchAnalyticsTimer);

    if (immediate) {
        renderCurrentFeed();
    } else {
        searchFilterTimer = setTimeout(renderCurrentFeed, 150);
    }

    if (normalizeSearchText(currentSearchTerm)) {
        searchAnalyticsTimer = setTimeout(() => logSearchEvent(revision), 1000);
    }
}

function clearBookSearch() {
    if (!bookSearchInput) return;
    bookSearchInput.value = '';
    updateBookSearch(true);
    bookSearchInput.focus();
}

bookSearchInput?.addEventListener('input', () => updateBookSearch());
bookSearchInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
        event.preventDefault();
        clearTimeout(searchFilterTimer);
        renderCurrentFeed();
        logSearchEvent(searchRevision);
    }
});
bookSearchClearBtn?.addEventListener('click', clearBookSearch);

function getSavedBookIdsFromUser(user) {
    const savedBooks = user?.user_metadata?.saved_books;
    return Array.isArray(savedBooks) ? savedBooks.filter((id) => typeof id === 'string') : [];
}

function updateSavedBookButtons(workId) {
    const isSaved = savedBookIds.has(String(workId));
    document.querySelectorAll('[data-save-book-id]').forEach((button) => {
        if (button.dataset.saveBookId !== String(workId)) return;
        button.textContent = isSaved ? '♥ Saved' : '＋ Save';
        button.style.color = isSaved ? '#fda4af' : '#f8fafc';
        button.setAttribute('aria-pressed', String(isSaved));
        button.classList.toggle('is-saved', isSaved);
    });
}

function renderSavedBookState(user) {
    savedBookIds.clear();
    getSavedBookIdsFromUser(user).forEach((id) => savedBookIds.add(id));
    document.querySelectorAll('[data-save-book-id]').forEach((button) => {
        updateSavedBookButtons(button.dataset.saveBookId);
    });
}

async function toggleSavedBook(work) {
    const activeSupabase = window.supabaseClient || supabaseClient;
    const { data: { session } } = await activeSupabase.auth.getSession();
    if (!session?.user) {
        promptSubscriberSignIn();
        return;
    }

    const workId = String(work.id);
    const wasSaved = savedBookIds.has(workId);
    const updatedIds = wasSaved
        ? Array.from(savedBookIds).filter((id) => id !== workId)
        : [...savedBookIds, workId];

    if (wasSaved) savedBookIds.delete(workId);
    else savedBookIds.add(workId);
    updateSavedBookButtons(workId);

    const { data, error } = await activeSupabase.auth.updateUser({
        data: {
            ...session.user.user_metadata,
            saved_books: updatedIds
        }
    });

    if (error) {
        renderSavedBookState(session.user);
        console.error('Failed to update saved books:', error);
        alert('Could not update your Saved Books. Please try again.');
        return;
    }

    renderSavedBookState(data.user);
    if (!wasSaved) {
        trackEvent('add_to_wishlist', {
            book_id: work.id,
            book_title: work.title,
            category: work.category
        });
    }
}

async function fetchWorks(category = 'all') {
    const booksGrid = document.getElementById('books-grid');
    if (!booksGrid) return;

    booksGrid.innerHTML = `<p style="grid-column: 1/-1; text-align: center;">Loading resources...</p>`;

    try {
        let query = supabaseClient
            .from('works')
            .select('*, profiles!author_id(paystack_subaccount_code, payout_region, intl_payout_details)')
            .in('status', ['approved', 'Approved'])
            .order('created_at', { ascending: false });

        if (category && category !== 'all') {
            query = query.eq('category', category);
        }

        const { data: works, error } = await query;

        if (error) {
            console.error('Error fetching works:', error.message);
            booksGrid.innerHTML = `<p style="grid-column: 1/-1; text-align: center;">Failed to load books.</p>`;
            return;
        }

        const activeSupabase = window.supabaseClient || supabaseClient;
        const { data: { session } } = await activeSupabase.auth.getSession();
        renderSavedBookState(session?.user);
        loadedUserId = session?.user?.id || null;
        loadedUserPurchases = [];

        if (session?.user) {
            const { data: purchases, error: purchasesError } = await activeSupabase
                .from('user_purchases')
                .select('corpus_id')
                .eq('user_id', session.user.id);
            if (purchasesError) console.error('Error fetching purchases for catalog:', purchasesError);
            loadedUserPurchases = purchases ? purchases.map((purchase) => purchase.corpus_id) : [];
        }

        loadedWorks = works || [];
        renderCurrentFeed();
        void refreshResumeReadingButton();

    } catch (err) {
        console.error('Failed to load works:', err);
        booksGrid.innerHTML = `<p style="grid-column: 1/-1; text-align: center;">Failed to load books.</p>`;
    }
}

async function openCatalogWork(work, userPurchases, currentUserId) {
    if (typeof closeDrawer === 'function') closeDrawer();
    const profilePageView = document.getElementById('profilePageView');
    if (profilePageView && profilePageView.style.display !== 'none') {
        profilePageView.style.display = 'none';
        const mainAppContainer = document.getElementById('mainAppContainer');
        if (mainAppContainer) mainAppContainer.style.display = 'block';
    }

    let purchases = userPurchases;
    let userId = currentUserId;

    if (typeof purchases === 'undefined') {
        const activeSupabase = window.supabaseClient || supabaseClient;
        const { data: { session } } = await activeSupabase.auth.getSession();
        userId = session?.user?.id || null;
        purchases = [];

        if (userId) {
            const { data, error } = await activeSupabase
                .from('user_purchases')
                .select('corpus_id')
                .eq('user_id', userId);
            if (error) {
                console.error('Could not verify book access:', error);
                alert('Could not verify access to this book. Please try again.');
                return;
            }
            purchases = data ? data.map((purchase) => purchase.corpus_id) : [];
        }
    }

    const isAuthor = Boolean(work.author_id && userId && work.author_id === userId);
    const isOwned = purchases.includes(work.id);
    if (work.access_type === 'purchase' && !isOwned && !isAuthor) {
        triggerIndividualPurchase(work);
        return;
    }
    await openReaderForWork(work);
}

function renderBooksGrid(works) {
    booksGrid.innerHTML = '';

    if (!works || works.length === 0) {
        if (normalizeSearchText(currentSearchTerm)) {
            const emptyState = document.createElement('div');
            emptyState.className = 'search-empty-state';
            const message = document.createElement('p');
            message.textContent = `No books matched "${currentSearchTerm.trim()}".`;
            const resetButton = document.createElement('button');
            resetButton.type = 'button';
            resetButton.className = 'search-reset-button';
            resetButton.textContent = 'Reset search';
            resetButton.addEventListener('click', clearBookSearch);
            emptyState.append(message, resetButton);
            booksGrid.appendChild(emptyState);
        } else {
            booksGrid.innerHTML = '<p style="grid-column: 1/-1; text-align: center;">No resources found for this category.</p>';
        }
        return;
    }

    const urlParams = new URLSearchParams(window.location.search);
    const targetBookQuery = urlParams.get('book');

    if (targetBookQuery && !window.__deepLinkOpened) {
        const matchingWork = works.find(w => w.slug === targetBookQuery || w.id === targetBookQuery);
        if (matchingWork) {
            window.__deepLinkOpened = true;
            if (typeof openReaderForWork === "function") {
                openReaderForWork(matchingWork);
            }
        }
    }

    works.forEach((work) => {
        const card = document.createElement('article');
        card.className = 'book-card';

        card.setAttribute('data-book-id', work.id);
        card.setAttribute('data-subfield', work.subfield ? work.subfield.trim() : 'general');

        const placeholderImg = '/novel-512.png';
        const imageSource = work.cover_url || placeholderImg;
        const descriptionText = work.description || 'Explore this research guide...';
        const authorName = work.author || 'Ann Alani';

        const isStandalone = work.access_type === 'purchase';
        const isUserOwned = loadedUserPurchases.includes(work.id);
        const isSaved = savedBookIds.has(String(work.id));

        const currentUserId = loadedUserId;
        const isAuthor = work.author_id && currentUserId && work.author_id === currentUserId;
        const hasFullAccess = isUserOwned || isAuthor;

        const isOfficialWork = !work.access_type || work.access_type === 'subscription';
        let badgeHTML = '';
        let buttonActionHTML = '';

        if (isStandalone) {
            if (hasFullAccess) {
                badgeHTML = `<span class="badge owned" style="background:#2e7d32; color:#fff; padding:2px 6px; border-radius:4px; font-size:0.7rem; font-weight:bold;">OWNED</span>`;
                buttonActionHTML = `<button class="btn-card-action" 
                style="margin-top:6px; padding:4px 10px; font-size:0.75rem; background:#38bdf8; color:#0f172a; border:none; border-radius:4px; cursor:pointer;">Read Book</button>`;
                card.onclick = (event) => {
                    event.stopPropagation();
                    openCatalogWork(work, loadedUserPurchases, currentUserId);
                };
            } else {
                const formattedPrice = work.price ? work.price.toLocaleString() : '1,500';
                badgeHTML = `<span class="badge paid" style="background:#e11d48; color:#fff; padding:2px 6px; border-radius:4px; font-size:0.7rem; font-weight:bold;">₦${formattedPrice}</span>`;
                buttonActionHTML = `<button class="btn-card-action btn-buy" 
                style="margin-top:6px; padding:4px 10px; font-size:0.75rem; background:#f59e0b; color:#0f172a; border:none; border-radius:4px; cursor:pointer; font-weight:bold;">Buy Work — ₦${formattedPrice}</button>`;

                card.onclick = (event) => {
                    event.stopPropagation();
                    openCatalogWork(work, loadedUserPurchases, currentUserId);
                };
            }
        } else if (isOfficialWork) {
            badgeHTML = `<span class="badge pass" style="background:#6366f1; color:#fff; padding:2px 6px; border-radius:4px; font-size:0.7rem; font-weight:bold;">GLEANWORD PASS</span>`;
            buttonActionHTML = `<button class="btn-card-action" 
            style="margin-top:6px; padding:4px 10px; font-size:0.75rem; background:#38bdf8; color:#0f172a; border:none; border-radius:4px; cursor:pointer;">Read Preview</button>`;
            card.onclick = (event) => {
                event.stopPropagation();
                openCatalogWork(work, loadedUserPurchases, currentUserId);
            };
        } else {
            badgeHTML = `<span class="badge free" style="background:#10b981; color:#fff; padding:2px 6px; border-radius:4px; font-size:0.7rem; font-weight:bold;">FREE CORPUS</span>`;
            buttonActionHTML = `<button class="btn-card-action" 
            style="margin-top:6px; padding:4px 10px; font-size:0.75rem; background:#38bdf8; color:#0f172a; border:none; border-radius:4px; cursor:pointer;">Read Entry</button>`;
            card.onclick = (event) => {
                event.stopPropagation();
                openCatalogWork(work, loadedUserPurchases, currentUserId);
            };
        }

        const bookSlugOrId = work.slug || work.id;
        const directLink = `${window.location.origin}${window.location.pathname}?book=${bookSlugOrId}`;

        card.innerHTML = `
      <!-- Compact cover thumbnail on the left -->
      <div style="flex-shrink: 0; width: 85px; aspect-ratio: 2/3; overflow: hidden; position: relative; border-radius: 4px;">
        <img src="${imageSource}" alt="${escapeHtml(work.title)}" style="width: 100%; height: 100%; object-fit: cover;" />
      </div>

      <!-- Title, Author, Badges, and Description on the right -->
      <div style="flex-grow: 1; display: flex; flex-direction: column; justify-content: space-between;">
        <div style="display: flex; justify-content: space-between; align-items: flex-start;">
          <h4 style="margin: 0; color: #f8fafc; font-size: 0.95rem;">${escapeHtml(work.title)}</h4>
          ${badgeHTML}
        </div>
        <span style="font-size: 0.75rem; color: #38bdf8;">By ${escapeHtml(work.author || 'Ann Alani')}</span>
        <p style="font-size: 0.75rem; color: #94a3b8; margin: 4px 0;">${escapeHtml(descriptionText)}</p>
        
        <!-- Action buttons including the new Copy Link button -->
        <div style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 4px;">
          <div style="flex: 1;">${buttonActionHTML}</div>
          <button type="button" class="save-book-btn${isSaved ? ' is-saved' : ''}" data-save-book-id="${escapeHtml(work.id)}" aria-pressed="${isSaved}" style="background: transparent; border: 1px solid #d94670; color: ${isSaved ? '#fda4af' : '#f8fafc'}; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 0.75rem; white-space: nowrap;">
            ${isSaved ? '♥ Saved' : '＋ Save'}
          </button>
          <button type="button" class="book-details-btn" style="background: transparent; border: 1px solid #444; color: #cbd5e1; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 0.75rem; white-space: nowrap;">
            Details
          </button>
          <button onclick="event.stopPropagation(); copyCardLink('${directLink}')" title="Copy Direct Book Link" style="background: transparent; border: 1px solid #444; color: #d4af37; padding: 4px 8px; border-radius: 4px; cursor: pointer; font-size: 0.75rem; white-space: nowrap;">
            🔗 Copy Link
          </button>
        </div>
      </div>
    `;

        const coverImage = card.querySelector('img');
        if (coverImage) {
            coverImage.addEventListener('error', () => {
                if (!coverImage.src.endsWith(placeholderImg)) {
                    coverImage.src = placeholderImg;
                }
            }, { once: true });
        }

        card.querySelector('.save-book-btn')?.addEventListener('click', (event) => {
            event.stopPropagation();
            toggleSavedBook(work);
        });
        card.querySelector('.book-details-btn')?.addEventListener('click', (event) => {
            event.stopPropagation();
            openBookDetailsModal(work);
        });

        booksGrid.appendChild(card);
    });
}

function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function openBookDetailsModal(work) {
    if (!work?.id) return;

    const activeSupabase = window.supabaseClient || supabaseClient;
    const { data: { session } } = await activeSupabase.auth.getSession();
    const isAuthor = session?.user?.id && work.author_id === session.user.id;
    let isOwned = false;

    if (session?.user && work.access_type === 'purchase' && !isAuthor) {
        const { data, error } = await activeSupabase
            .from('user_purchases')
            .select('id')
            .eq('user_id', session.user.id)
            .eq('corpus_id', work.id)
            .limit(1);
        if (error) console.error('Could not check book ownership:', error);
        isOwned = Boolean(data?.length);
    }

    document.getElementById('book-details-modal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'book-details-modal';
    modal.className = 'modal-overlay';
    modal.style.cssText = 'position:fixed; inset:0; z-index:10001; display:flex; align-items:center; justify-content:center; padding:20px; background:rgba(0,0,0,0.78);';

    const isPaid = work.access_type === 'purchase';
    const accessText = isPaid
        ? `One-time purchase · ₦${Number(work.price || 0).toLocaleString()}`
        : work.access_type === 'subscription'
            ? 'GleanWord Pass'
            : 'Free';
    const coverUrl = work.cover_url || '/novel-512.png';
    modal.innerHTML = `
      <div role="dialog" aria-modal="true" aria-labelledby="book-details-title" style="position:relative; background:#1e1e2e; color:#fff; padding:24px; border-radius:14px; width:100%; max-width:480px; max-height:85vh; overflow-y:auto; border:1px solid #444;">
        <button type="button" class="close-book-details" aria-label="Close book details" style="position:absolute; top:12px; right:14px; background:transparent; border:0; color:#fff; font-size:24px; cursor:pointer;">&times;</button>
        <div style="display:flex; gap:16px; align-items:flex-start; padding-right:20px;">
          <img src="${escapeHtml(coverUrl)}" alt="" style="width:92px; aspect-ratio:2/3; object-fit:cover; border-radius:6px; flex-shrink:0;">
          <div>
            <h2 id="book-details-title" style="font-size:1.2rem; margin:0 0 8px;">${escapeHtml(work.title || 'Untitled Book')}</h2>
            <p style="margin:0 0 8px; color:#38bdf8;">By ${escapeHtml(work.author || work.author_name || 'GleanWord Author')}</p>
            <p style="margin:0 0 8px; text-transform:capitalize; color:#aaa;">${escapeHtml(work.category || 'General')}</p>
            <p style="margin:0; color:#d4af37;">${escapeHtml(accessText)}</p>
          </div>
        </div>
        <p style="line-height:1.5; color:#cbd5e1; margin:18px 0;">${escapeHtml(work.description || 'No description available.')}</p>
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          <button type="button" class="save-book-btn${savedBookIds.has(String(work.id)) ? ' is-saved' : ''}" data-save-book-id="${escapeHtml(work.id)}" aria-pressed="${savedBookIds.has(String(work.id))}" style="background:transparent; border:1px solid #d94670; color:#f8fafc; padding:10px 14px; border-radius:6px; cursor:pointer;">
            ${savedBookIds.has(String(work.id)) ? '♥ Saved' : '＋ Save'}
          </button>
          <button type="button" class="open-book-from-details" style="background:#38bdf8; color:#0f172a; border:0; padding:10px 14px; border-radius:6px; font-weight:bold; cursor:pointer;">
            ${isPaid && !isOwned && !isAuthor ? 'Buy Book' : 'Open Book'}
          </button>
        </div>
      </div>
    `;

    const closeModal = () => modal.remove();
    modal.addEventListener('click', (event) => {
        if (event.target === modal || event.target.closest('.close-book-details')) closeModal();
    });
    modal.querySelector('.save-book-btn')?.addEventListener('click', () => toggleSavedBook(work));
    modal.querySelector('.open-book-from-details')?.addEventListener('click', () => {
        closeModal();
        if (isPaid && !isOwned && !isAuthor) triggerIndividualPurchase(work);
        else openReaderForWork(work);
    });
    document.body.appendChild(modal);
}

let currentChapterIndex = 0;
let currentWorkChapters = [];
let currentReaderWork = null;
let currentReaderIsComic = false;
let currentComicPageCount = 0;
let nonComicResizeTimer = null;
let horizontalPageTurnLocked = false;
let horizontalPageTurnTimer = null;
let horizontalWheelAccumulator = 0;
let horizontalWheelLockUntil = 0;
let horizontalWheelResidualDirection = 0;
let horizontalWheelIdleTimer = null;
let nonComicHorizontalPageIndex = 0;
let nonComicHorizontalPageCount = 1;
const NON_COMIC_HORIZONTAL_PAGE_GAP = 48;
let nonComicLayoutRevision = 0;
let nonComicPageTransitionRevision = 0;

function resetNonComicTrackpadPaging() {
    clearTimeout(horizontalWheelIdleTimer);
    horizontalWheelIdleTimer = null;
    horizontalWheelAccumulator = 0;
    horizontalWheelLockUntil = 0;
    horizontalWheelResidualDirection = 0;
}

function armHorizontalWheelIdleReset() {
    clearTimeout(horizontalWheelIdleTimer);
    horizontalWheelIdleTimer = setTimeout(resetNonComicTrackpadPaging, 100);
}

function handleDiscreteHorizontalWheel(event, turnPage) {
    if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) * 1.2) return false;
    event.preventDefault();

    const deltaDirection = Math.sign(event.deltaX);
    if (horizontalWheelResidualDirection) {
        if (Math.abs(event.deltaX) < 3) {
            resetNonComicTrackpadPaging();
            return true;
        }
        const reversedCleanly = deltaDirection !== horizontalWheelResidualDirection &&
            Math.abs(event.deltaX) >= 20;
        if (reversedCleanly) {
            resetNonComicTrackpadPaging();
        } else {
            armHorizontalWheelIdleReset();
            return true;
        }
    }

    const now = performance.now();
    if (now < horizontalWheelLockUntil) {
        armHorizontalWheelIdleReset();
        return true;
    }
    if (horizontalWheelAccumulator && Math.sign(horizontalWheelAccumulator) !== deltaDirection) {
        horizontalWheelAccumulator = 0;
    }
    horizontalWheelAccumulator += event.deltaX;
    armHorizontalWheelIdleReset();
    if (Math.abs(horizontalWheelAccumulator) < 45) return true;

    const direction = Math.sign(horizontalWheelAccumulator);
    horizontalWheelAccumulator = 0;
    horizontalWheelResidualDirection = direction;
    horizontalWheelLockUntil = now + 260;
    armHorizontalWheelIdleReset();
    turnPage(direction);
    return true;
}

function clearNonComicPageFlip() {
    clearTimeout(horizontalPageTurnTimer);
    horizontalPageTurnTimer = null;
    horizontalPageTurnLocked = false;
    resetNonComicTrackpadPaging();
    const overlay = document.getElementById('reader-page-flip-overlay');
    if (overlay) {
        overlay.classList.remove('flip-forward', 'flip-backward');
        overlay.hidden = true;
    }
}

function getNonComicHorizontalPageWidth(body) {
    return Math.max(1, Math.floor(body.clientWidth));
}

function getNonComicScrollProgress() {
    const body = document.getElementById('reader-body');
    if (!body || currentReaderIsComic) return 0;
    if (currentReadingLayout === 'horizontal') {
        return nonComicHorizontalPageCount > 1
            ? nonComicHorizontalPageIndex / (nonComicHorizontalPageCount - 1)
            : 0;
    }
    const maxScroll = body.scrollHeight - body.clientHeight;
    return maxScroll > 0 ? Math.max(0, Math.min(1, body.scrollTop / maxScroll)) : 0;
}

function setNonComicHorizontalPage(pageIndex, animate = false) {
    const body = document.getElementById('reader-body');
    const viewport = document.getElementById('noncomic-reader-viewport');
    const clipFrame = document.getElementById('noncomic-reader-clip-frame');
    if (!body || currentReaderIsComic || currentReadingLayout !== 'horizontal') return;
    const index = Math.max(0, Math.min(nonComicHorizontalPageCount - 1, Math.floor(pageIndex)));
    nonComicHorizontalPageIndex = index;
    const pageWidth = getNonComicHorizontalPageWidth(body);
    const stride = pageWidth + NON_COMIC_HORIZONTAL_PAGE_GAP;
    const transitionRevision = ++nonComicPageTransitionRevision;
    const transitionDuration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 80 : 240;
    body.style.transition = animate ? `transform ${transitionDuration}ms ease-out` : 'none';
    body.style.transform = `translate3d(-${index * stride}px, 0, 0)`;
    body.scrollLeft = 0;
    body.scrollTop = 0;
    if (viewport) {
        viewport.scrollLeft = 0;
        viewport.scrollTop = 0;
    }
    if (clipFrame) {
        clipFrame.scrollLeft = 0;
        clipFrame.scrollTop = 0;
    }
    if (!animate) requestAnimationFrame(() => {
        if (transitionRevision === nonComicPageTransitionRevision &&
            !currentReaderIsComic && currentReadingLayout === 'horizontal') body.style.transition = '';
    });
}

function measureNonComicHorizontalLayout(savedProgress = 0, requestedPageIndex = null) {
    const readerView = document.getElementById('reader-view');
    const viewport = document.getElementById('noncomic-reader-viewport');
    const clipFrame = document.getElementById('noncomic-reader-clip-frame');
    const track = document.getElementById('reader-body');
    if (!readerView || !viewport || !clipFrame || !track ||
        currentReaderIsComic || currentReadingLayout !== 'horizontal') return;

    const revision = ++nonComicLayoutRevision;
    clipFrame.style.width = '100%';
    clipFrame.style.height = '100%';
    const pageWidth = Math.floor(clipFrame.clientWidth);
    const pageHeight = Math.floor(clipFrame.clientHeight);
    if (pageWidth < 1 || pageHeight < 1) return;

    clipFrame.style.width = `${pageWidth}px`;
    clipFrame.style.height = `${pageHeight}px`;
    clipFrame.style.boxSizing = 'border-box';
    clipFrame.style.overflow = 'hidden';
    track.style.boxSizing = 'border-box';
    track.style.width = `${pageWidth}px`;
    track.style.height = `${pageHeight}px`;
    track.style.minWidth = '0';
    track.style.minHeight = '0';
    track.style.padding = '0';
    track.style.overflowX = 'visible';
    track.style.overflowY = 'visible';
    track.style.columnWidth = `${pageWidth}px`;
    track.style.columnGap = `${NON_COMIC_HORIZONTAL_PAGE_GAP}px`;
    track.style.columnFill = 'auto';
    track.style.transform = 'none';
    track.style.transition = 'none';
    track.scrollLeft = 0;
    track.scrollTop = 0;
    viewport.scrollLeft = 0;
    viewport.scrollTop = 0;
    clipFrame.scrollLeft = 0;
    clipFrame.scrollTop = 0;

    requestAnimationFrame(() => {
        if (revision !== nonComicLayoutRevision || currentReaderIsComic ||
            currentReadingLayout !== 'horizontal') return;
        const pageCount = Math.max(1, Math.ceil(
            (track.scrollWidth + NON_COMIC_HORIZONTAL_PAGE_GAP) /
            (pageWidth + NON_COMIC_HORIZONTAL_PAGE_GAP)
        ));
        nonComicHorizontalPageCount = pageCount;
        const pageIndex = Number.isInteger(requestedPageIndex)
            ? requestedPageIndex
            : Math.round(Math.max(0, Math.min(1, savedProgress)) * (pageCount - 1));
        setNonComicHorizontalPage(pageIndex);
    });
}

function clearNonComicHorizontalLayout() {
    nonComicLayoutRevision++;
    nonComicPageTransitionRevision++;
    nonComicHorizontalPageIndex = 0;
    nonComicHorizontalPageCount = 1;
    document.getElementById('reader-view')?.classList.remove('non-comic-horizontal-mode');
    const body = document.getElementById('reader-body');
    if (body) {
        body.style.width = '';
        body.style.height = '';
        body.style.minWidth = '';
        body.style.minHeight = '';
        body.style.padding = '';
        body.style.overflowX = '';
        body.style.overflowY = '';
        body.style.columnWidth = '';
        body.style.columnGap = '';
        body.style.columnFill = '';
        body.style.transform = '';
        body.style.transition = '';
    }
    const clipFrame = document.getElementById('noncomic-reader-clip-frame');
    if (clipFrame) {
        clipFrame.style.width = '';
        clipFrame.style.height = '';
        clipFrame.style.boxSizing = '';
        clipFrame.style.overflow = '';
    }
}

function applyNonComicReadingLayout(layout, savedProgress) {
    if (currentReaderIsComic || (layout !== 'horizontal' && layout !== 'vertical')) return;
    const body = document.getElementById('reader-body');
    const readerView = document.getElementById('reader-view');
    if (!body || !readerView) return;

    body.classList.add('non-comic-reader-body');
    body.dataset.readingLayout = layout;
    const isHorizontal = layout === 'horizontal';
    readerView.classList.toggle('non-comic-horizontal-mode', isHorizontal);
    if (isHorizontal) {
        requestAnimationFrame(() => {
            requestAnimationFrame(() => measureNonComicHorizontalLayout(savedProgress));
        });
        return;
    }

    clearNonComicHorizontalLayout();
    body.style.scrollBehavior = 'auto';

    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            if (currentReaderIsComic || body.dataset.readingLayout !== layout) return;
            const progress = Number.isFinite(savedProgress) ? savedProgress : 0;
            const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
            body.scrollTop = maxScroll * progress;
            body.scrollLeft = 0;
            body.style.scrollBehavior = '';
        });
    });
}

function setNonComicReadingLayout(layout) {
    if (currentReaderIsComic || (layout !== 'horizontal' && layout !== 'vertical')) return;
    const progress = getNonComicScrollProgress();
    clearNonComicPageFlip();
    currentReadingLayout = layout;
    localStorage.setItem('gleanword_reading_layout', layout);
    applyNonComicReadingLayout(layout, progress);
}

function reflowNonComicReader() {
    if (currentReaderIsComic || document.getElementById('reader-view').classList.contains('hidden')) return;
    applyNonComicReadingLayout(currentReadingLayout, getNonComicScrollProgress());
}

function queueNonComicReflow() {
    clearTimeout(nonComicResizeTimer);
    nonComicResizeTimer = setTimeout(reflowNonComicReader, 100);
}

window.addEventListener('resize', queueNonComicReflow);
window.addEventListener('orientationchange', queueNonComicReflow);
let activeReaderProgressTimer = null;
let suppressReadingProgressUntil = 0;
let pendingReaderProgress = null;
let lastRenderedProgressWorkId = null;
let lastRenderedProgressChapterIndex = null;
let resumePromptResolver = null;

const READING_PROGRESS_STORAGE_PREFIX = 'gleanword-reading-progress:';
const READING_PROGRESS_FIELDS = 'user_id,work_id,work_type,chapter_index,chapter_label,page_number,total_pages,last_read_at';
const resumeReadingButton = document.getElementById('resume-reading-button');

function readingProgressStorageKey(workId, userId = null) {
    return `${READING_PROGRESS_STORAGE_PREFIX}${userId || 'guest'}:${workId}`;
}

function writeLocalReadingProgress(progress) {
    try {
        localStorage.setItem(
            readingProgressStorageKey(progress.work_id, progress.user_id),
            JSON.stringify(progress)
        );
    } catch (error) {
        console.warn('Could not save reading progress on this device:', error);
    }
}

function isProgressNewer(candidate, existing) {
    return Boolean(candidate && (!existing ||
        readingProgressTimestamp(candidate.last_read_at) > readingProgressTimestamp(existing.last_read_at)));
}

function readingProgressTimestamp(value) {
    return typeof value === 'number' ? value : Date.parse(value) || 0;
}

function withReadingProgressTimeout(promise, label, timeoutMs = 700) {
    let timerId;
    return Promise.race([
        promise,
        new Promise((resolve, reject) => {
            timerId = setTimeout(() => reject(new Error(`${label} timed out.`)), timeoutMs);
        })
    ]).finally(() => clearTimeout(timerId));
}

async function getReadingProgressSession() {
    try {
        const result = await withReadingProgressTimeout(
            supabaseClient.auth.getSession(),
            'Reading progress authentication'
        );
        return result?.data?.session || null;
    } catch (error) {
        console.warn('Could not check the account for reading progress; keeping progress on this device:', error);
        return null;
    }
}

async function loadReadingProgress(work) {
    let progress = getLocalProgressEntries(work.id)
        .sort((left, right) =>
            readingProgressTimestamp(right.last_read_at) - readingProgressTimestamp(left.last_read_at))[0] || null;
    if (!progress && work.source_file_provider === 'r2' && work.source_file_type === 'pdf') {
        try {
            const pageNumber = Number(localStorage.getItem(`r2-comic-last-page:${work.id}`));
            if (Number.isSafeInteger(pageNumber) && pageNumber > 1) {
                progress = {
                    user_id: null,
                    work_id: work.id,
                    work_type: work.category || 'comic',
                    chapter_index: 0,
                    chapter_label: 'Comic',
                    page_number: pageNumber,
                    total_pages: null,
                    last_read_at: new Date().toISOString(),
                    work_title: work.title,
                    work_category: work.category
                };
                writeLocalReadingProgress(progress);
            }
        } catch (error) {
            console.warn('Could not read the previous comic page:', error);
        }
    }
    if (progress) {
        void mergeCloudReadingProgress(work, progress);
        return progress;
    }

    const session = await getReadingProgressSession();
    const userId = session?.user?.id || null;
    if (!userId) return null;
    try {
        const result = await withReadingProgressTimeout(
            supabaseClient
                .from('reading_progress')
                .select(READING_PROGRESS_FIELDS)
                .eq('user_id', userId)
                .eq('work_id', work.id)
                .maybeSingle(),
            'Cloud reading progress lookup'
        );
        if (result?.error) {
            console.warn('Could not load cloud reading progress; using this device’s saved position:', result.error);
            return null;
        }
        if (!result?.data) return null;
        progress = { ...result.data, work_title: work.title, work_category: work.category };
        writeLocalReadingProgress(progress);
    } catch (error) {
        console.warn('Could not load cloud reading progress; using this device’s saved position:', error);
    }
    return progress;
}

async function mergeCloudReadingProgress(work, localProgress) {
    const session = await getReadingProgressSession();
    const userId = session?.user?.id || null;
    if (!userId) return;
    try {
        const result = await withReadingProgressTimeout(
            supabaseClient
                .from('reading_progress')
                .select(READING_PROGRESS_FIELDS)
                .eq('user_id', userId)
                .eq('work_id', work.id)
                .maybeSingle(),
            'Cloud reading progress lookup'
        );
        if (result?.error) {
            console.warn('Could not merge cloud reading progress; keeping the local position:', result.error);
        } else {
            const latestLocalProgress = getLocalProgressEntries(work.id)
                .sort((left, right) =>
                    readingProgressTimestamp(right.last_read_at) -
                    readingProgressTimestamp(left.last_read_at))[0] || localProgress;
            if (isProgressNewer(result?.data, latestLocalProgress)) {
                writeLocalReadingProgress({
                    ...result.data,
                    work_title: work.title,
                    work_category: work.category
                });
            } else if (isProgressNewer(latestLocalProgress, result?.data)) {
                void syncReadingProgress({ ...latestLocalProgress, user_id: userId });
            }
        }
    } catch (error) {
        console.warn('Could not merge cloud reading progress; keeping the local position:', error);
    }
}

async function syncReadingProgress(progress) {
    try {
        const session = await getReadingProgressSession();
        const userId = progress.user_id || session?.user?.id;
        if (!userId) return;
        const payload = {
            user_id: userId,
            work_id: progress.work_id,
            work_type: progress.work_type,
            chapter_index: progress.chapter_index,
            chapter_label: progress.chapter_label,
            page_number: progress.page_number,
            total_pages: progress.total_pages,
            last_read_at: progress.last_read_at
        };
        const result = await withReadingProgressTimeout(
            supabaseClient
                .from('reading_progress')
                .select(READING_PROGRESS_FIELDS)
                .eq('user_id', userId)
                .eq('work_id', progress.work_id)
                .maybeSingle(),
            'Cloud reading progress comparison'
        );
        if (result?.error) {
            console.warn('Could not compare cloud reading progress before saving:', result.error);
            return;
        }
        const latestLocalProgress = getLocalProgressEntries(progress.work_id)
            .sort((left, right) =>
                readingProgressTimestamp(right.last_read_at) -
                readingProgressTimestamp(left.last_read_at))[0] || progress;
        if (isProgressNewer(result?.data, latestLocalProgress)) {
            writeLocalReadingProgress({
                ...result.data,
                work_title: progress.work_title,
                work_category: progress.work_category
            });
            return;
        }
        const progressToSave = isProgressNewer(latestLocalProgress, progress)
            ? latestLocalProgress
            : progress;
        payload.chapter_index = progressToSave.chapter_index;
        payload.chapter_label = progressToSave.chapter_label;
        payload.page_number = progressToSave.page_number;
        payload.total_pages = progressToSave.total_pages;
        payload.last_read_at = progressToSave.last_read_at;
        const saved = await withReadingProgressTimeout(
            supabaseClient
                .from('reading_progress')
                .upsert(payload, { onConflict: 'user_id,work_id' }),
            'Cloud reading progress save'
        );
        if (saved?.error) console.warn('Could not sync reading progress to Supabase:', saved.error);
    } catch (error) {
        console.warn('Could not sync reading progress to Supabase; local progress is preserved:', error);
    }
}

function scheduleReadingProgressSave(pageDetails = {}) {
    const work = currentReaderWork;
    if (!work || !document.getElementById('reader-view')?.classList.contains('hidden')) return;
    const chapter = currentWorkChapters[currentChapterIndex];
    const chapterTitle = document.getElementById('reader-chapter-title')?.textContent ||
        chapter?.title || '';
    const body = document.getElementById('reader-body');
    const defaultPageNumber = currentReaderIsComic
        ? Math.max(1, Math.floor((body?.scrollLeft || 0) / Math.max(1, body?.clientWidth || 1)) + 1)
        : currentReadingLayout === 'horizontal'
            ? nonComicHorizontalPageIndex + 1
            : Math.max(1, Math.floor((body?.scrollTop || 0) / Math.max(1, body?.clientHeight || 1)) + 1);
    const totalPages = Object.prototype.hasOwnProperty.call(pageDetails, 'totalPages')
        ? pageDetails.totalPages
        : currentReaderIsComic
            ? currentComicPageCount || null
            : currentReadingLayout === 'horizontal'
                ? nonComicHorizontalPageCount
                : Math.max(1, Math.ceil((body?.scrollHeight || 1) / Math.max(1, body?.clientHeight || 1)));
    const progress = {
        user_id: null,
        work_id: work.id,
        work_type: work.category || 'book',
        chapter_index: currentChapterIndex,
        chapter_label: chapterTitle,
        page_number: pageDetails.pageNumber ?? defaultPageNumber,
        total_pages: totalPages,
        last_read_at: new Date().toISOString(),
        work_title: work.title,
        work_category: work.category
    };

    pendingReaderProgress = progress;
    writeLocalReadingProgress(progress);
    clearTimeout(activeReaderProgressTimer);
    activeReaderProgressTimer = setTimeout(() => {
        void flushReadingProgress();
    }, 100);
}

function saveInitialReadingProgress(work, pageNumber, totalPages = null) {
    const chapter = currentWorkChapters[currentChapterIndex];
    const chapterLabel = currentReaderIsComic
        ? 'Comic'
        : document.getElementById('reader-chapter-title')?.textContent || chapter?.title || '';
    const progress = {
        user_id: null,
        work_id: work.id,
        work_type: work.category || 'book',
        chapter_index: currentChapterIndex,
        chapter_label: chapterLabel,
        page_number: Math.max(1, Number(pageNumber) || 1),
        total_pages: totalPages,
        last_read_at: new Date().toISOString(),
        work_title: work.title,
        work_category: work.category
    };
    pendingReaderProgress = progress;
    writeLocalReadingProgress(progress);
    showResumeReadingButton(progress);
    clearTimeout(activeReaderProgressTimer);
    activeReaderProgressTimer = setTimeout(() => {
        void flushReadingProgress();
    }, 100);
}

async function flushReadingProgress(waitForSync = false) {
    clearTimeout(activeReaderProgressTimer);
    activeReaderProgressTimer = null;
    const progress = pendingReaderProgress;
    pendingReaderProgress = null;
    if (!progress) {
        void refreshResumeReadingButton();
        return;
    }
    writeLocalReadingProgress(progress);
    const sync = async () => {
        const session = await getReadingProgressSession();
        progress.user_id = session?.user?.id || null;
        writeLocalReadingProgress(progress);
        if (progress.user_id) await syncReadingProgress(progress);
    };
    if (waitForSync) {
        await sync();
    } else {
        void sync();
    }
    void refreshResumeReadingButton();
}

window.addEventListener('pagehide', () => {
    void flushReadingProgress();
});

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushReadingProgress();
});

function promptToResumeReading(work, progress) {
    const prompt = document.getElementById('reading-progress-prompt');
    const copy = document.getElementById('reading-progress-copy');
    const largePdfNote = document.getElementById('reading-progress-large-pdf-note');
    if (!prompt || !copy) return Promise.resolve(true);

    const isComic = String(work.category || '').toLowerCase() === 'comic';
    const isPageBasedWork = isComic || String(work.source_file_type || '').toLowerCase() === 'pdf';
    const startButton = document.getElementById('reading-progress-start-btn');
    if (isPageBasedWork) {
        copy.textContent = `Welcome back — you stopped at Page ${progress.page_number}. Do you want to continue from where you stopped reading?`;
        if (startButton) startButton.textContent = 'Start from Page 1';
    } else {
        const chapter = progress.chapter_label || `Chapter ${Number(progress.chapter_index || 0) + 1}`;
        const savedLocation = `${chapter}${progress.page_number > 1 ? ` (Page ${progress.page_number})` : ''}`;
        copy.textContent = `Welcome back — you stopped at ${savedLocation}. Do you want to continue from where you stopped reading?`;
        if (startButton) startButton.textContent = 'Start from Chapter 1';
    }
    const isLargeR2Pdf = work.source_file_provider === 'r2' &&
        work.source_file_type === 'pdf' && progress.page_number > 1;
    largePdfNote.hidden = !isLargeR2Pdf;
    if (isLargeR2Pdf) {
        largePdfNote.textContent = `Large PDF: jumping to Page ${progress.page_number} may take a few minutes to load.`;
    }
    prompt.hidden = false;
    document.getElementById('reading-progress-continue-btn')?.focus();
    return new Promise(resolve => {
        resumePromptResolver = resolve;
    });
}

function finishReadingProgressPrompt(continueReading) {
    if (!resumePromptResolver) return;
    const resolve = resumePromptResolver;
    resumePromptResolver = null;
    document.getElementById('reading-progress-prompt').hidden = true;
    resolve(continueReading);
}

document.getElementById('reading-progress-continue-btn')?.addEventListener('click', () => {
    finishReadingProgressPrompt(true);
});
document.getElementById('reading-progress-start-btn')?.addEventListener('click', () => {
    finishReadingProgressPrompt(false);
});

let fullscreenControlsTimer = null;

function showFullscreenReaderControls(visible, autoHide = false) {
    const controls = document.getElementById('fullscreen-reader-controls');
    if (!controls || !readerView.classList.contains('reader-full-screen')) return;
    clearTimeout(fullscreenControlsTimer);
    controls.hidden = !visible;
    readerView.classList.toggle('fullscreen-controls-visible', visible);
    if (visible && autoHide) {
        fullscreenControlsTimer = setTimeout(() => {
            showFullscreenReaderControls(false);
        }, 5000);
    }
}

function setReaderFullScreen(enabled) {
    readerView.classList.toggle('reader-full-screen', enabled);
    document.getElementById('reader-fullscreen-btn')?.setAttribute('aria-pressed', String(enabled));
    if (enabled) {
        showFullscreenReaderControls(true, true);
    } else {
        clearTimeout(fullscreenControlsTimer);
        readerView.classList.remove('fullscreen-controls-visible');
        const controls = document.getElementById('fullscreen-reader-controls');
        if (controls) controls.hidden = true;
    }
    if (!currentReaderIsComic) queueNonComicReflow();
}

function exitReaderFullScreen() {
    setReaderFullScreen(false);
}

document.getElementById('reader-fullscreen-btn')?.addEventListener('click', () => {
    setReaderFullScreen(true);
});
document.getElementById('fullscreen-exit-btn')?.addEventListener('click', exitReaderFullScreen);
document.getElementById('fullscreen-page-prev')?.addEventListener('click', () => {
    document.getElementById('page-left-btn')?.click();
});
document.getElementById('fullscreen-page-next')?.addEventListener('click', () => {
    document.getElementById('page-right-btn')?.click();
});
document.getElementById('fullscreen-theme-toggle')?.addEventListener('click', () => {
    setDarkMode(!document.body.classList.contains('dark-mode'));
});
document.getElementById('fullscreen-bookmark-btn')?.addEventListener('click', () => {
    document.getElementById('reader-bookmark-btn')?.click();
});

document.getElementById('reader-body')?.addEventListener('click', event => {
    if (!readerView.classList.contains('reader-full-screen') ||
        event.detail > 1 ||
        event.target.closest('.fullscreen-reader-controls') ||
        event.target.closest('button, a, input, textarea, select')) return;
    const bounds = !currentReaderIsComic && currentReadingLayout === 'horizontal'
        ? readerViewport.getBoundingClientRect()
        : event.currentTarget.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    if (x < bounds.width * 0.3 || x > bounds.width * 0.7 ||
        y < bounds.height * 0.25 || y > bounds.height * 0.75) return;
    const controls = document.getElementById('fullscreen-reader-controls');
    showFullscreenReaderControls(Boolean(controls?.hidden), true);
});

document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && readerView.classList.contains('reader-full-screen')) {
        setReaderFullScreen(false);
    }
});

function getLocalProgressEntries(workId = null) {
    const entries = [];
    try {
        for (let index = 0; index < localStorage.length; index++) {
            const key = localStorage.key(index);
            if (!key?.startsWith(READING_PROGRESS_STORAGE_PREFIX)) continue;
            const progress = JSON.parse(localStorage.getItem(key) || 'null');
            if (progress && (!workId || progress.work_id === workId)) entries.push(progress);
        }
    } catch (error) {
        console.warn('Could not list saved reading progress:', error);
    }
    return entries;
}

function findCachedProgressWork(progress) {
    if (!progress) return null;
    if (currentReaderWork?.id === progress.work_id) return currentReaderWork;
    return loadedWorks.find(work => work.id === progress.work_id) || null;
}

function showResumeReadingButton(progress) {
    if (!resumeReadingButton || !progress) return;
    const work = findCachedProgressWork(progress);
    const title = work?.title || progress.work_title || 'your last-read book';
    const category = work?.category || progress.work_category || progress.work_type;
    const location = String(category || '').toLowerCase() === 'comic'
        ? `Page ${progress.page_number}`
        : progress.chapter_label || `Chapter ${Number(progress.chapter_index || 0) + 1}`;
    resumeReadingButton.textContent = `Welcome back — Continue ${title} at ${location}`;
    resumeReadingButton.hidden = false;
    resumeReadingButton.onclick = async () => {
        resumeReadingButton.disabled = true;
        try {
            let targetWork = findCachedProgressWork(progress);
            if (!targetWork) {
                const result = await withReadingProgressTimeout(
                    supabaseClient
                        .from('works')
                        .select('*, profiles!author_id(paystack_subaccount_code, payout_region, intl_payout_details)')
                        .eq('id', progress.work_id)
                        .single(),
                    'Last-read work lookup'
                );
                if (result?.error) throw result.error;
                targetWork = result?.data;
            }
            if (!targetWork) throw new Error('The saved work is not available in the catalog.');
            await openReaderForWork(targetWork, { resumeProgress: progress });
        } catch (error) {
            console.error('Could not continue the most recently read work:', error);
            alert('Could not reopen your last-read book. Please try again.');
        } finally {
            resumeReadingButton.disabled = false;
        }
    };
}

async function refreshResumeReadingButton() {
    if (!resumeReadingButton) return;
    let latestProgress = getLocalProgressEntries()
        .sort((left, right) =>
            readingProgressTimestamp(right.last_read_at) - readingProgressTimestamp(left.last_read_at))[0] || null;
    if (latestProgress) showResumeReadingButton(latestProgress);
    else resumeReadingButton.hidden = true;

    const session = await getReadingProgressSession();
    const userId = session?.user?.id || null;
    if (userId) {
        try {
            const result = await withReadingProgressTimeout(
                supabaseClient
                    .from('reading_progress')
                    .select(READING_PROGRESS_FIELDS)
                    .eq('user_id', userId)
                    .order('last_read_at', { ascending: false })
                    .limit(1)
                    .maybeSingle(),
                'Latest cloud reading progress lookup'
            );
            if (result?.error) {
                console.warn('Could not find the latest cloud reading position:', result.error);
            } else {
                const currentLatestProgress = getLocalProgressEntries()
                    .sort((left, right) =>
                        readingProgressTimestamp(right.last_read_at) -
                        readingProgressTimestamp(left.last_read_at))[0] || latestProgress;
                if (isProgressNewer(result?.data, currentLatestProgress)) {
                    latestProgress = { ...result.data };
                    const cachedWork = findCachedProgressWork(latestProgress);
                    latestProgress.work_title = cachedWork?.title;
                    latestProgress.work_category = cachedWork?.category;
                    writeLocalReadingProgress(latestProgress);
                } else {
                    latestProgress = currentLatestProgress;
                }
                if (latestProgress) showResumeReadingButton(latestProgress);
            }
        } catch (error) {
            console.warn('Could not find the latest cloud reading position:', error);
        }
    }
}

document.getElementById('reader-body')?.addEventListener('scroll', () => {
    if (!currentReaderWork || activeR2ComicPdfNavigate) return;
    if (Date.now() < suppressReadingProgressUntil) return;
    if (currentReaderIsComic) {
        const surface = activeComicZoomSurface();
        const pageNumber = Number(surface?.dataset.comicPageNumber) ||
            Math.max(1, Math.round((document.getElementById('reader-body').scrollLeft || 0) /
                Math.max(1, document.getElementById('reader-body').clientWidth)) + 1);
        scheduleReadingProgressSave({ pageNumber, totalPages: currentComicPageCount || null });
    } else {
        scheduleReadingProgressSave();
    }
});

let comicZoomScale = 1;
let comicZoomSurface = null;
let comicZoomPageIndex = -1;
let comicZoomBaseScrollPosition = null;
let comicZoomGestureOccurred = false;
let comicPinchStart = null;
let comicLastTap = null;
let comicMousePanStart = null;

function activeComicZoomSurface() {
    const body = document.getElementById('reader-body');
    const surfaces = Array.from(body?.querySelectorAll('.comic-page-surface') || []);
    if (!surfaces.length) return null;
    if (comicZoomScale > 1 && comicZoomSurface?.isConnected) return comicZoomSurface;
    if (surfaces.length === 1) return surfaces[0];
    const viewportCenter = body.scrollLeft + body.clientWidth / 2;
    const pageIndex = surfaces.reduce((closestIndex, surface, index) => {
        const surfaceCenter = surface.offsetLeft + surface.offsetWidth / 2;
        const closest = surfaces[closestIndex];
        const closestCenter = closest.offsetLeft + closest.offsetWidth / 2;
        return Math.abs(surfaceCenter - viewportCenter) <
            Math.abs(closestCenter - viewportCenter)
            ? index
            : closestIndex;
    }, 0);
    if (pageIndex !== comicZoomPageIndex) {
        resetComicZoom();
        comicZoomPageIndex = pageIndex;
    }
    return surfaces[pageIndex];
}

function updateComicZoomLabels() {
    document.querySelectorAll('[data-comic-zoom="reset"]').forEach(button => {
        button.textContent = `${Math.round(comicZoomScale * 100)}%`;
    });
}

function applyComicZoomTransform(surface = activeComicZoomSurface()) {
    if (!surface) return;
    comicZoomSurface = surface;
    const body = document.getElementById('reader-body');
    const zoomed = comicZoomScale > 1;
    const surfaces = Array.from(body?.querySelectorAll('.comic-page-surface') || []);
    if (body) {
        if (zoomed) body.dataset.comicZoomed = 'true';
        else delete body.dataset.comicZoomed;
        body.style.overflowY = zoomed ? 'hidden' : 'auto';
        surfaces.forEach(page => page.classList.toggle('is-comic-zoom-active', zoomed && page === surface));
        if (zoomed) {
            const pdfToolbar = body.querySelector('.comic-pdf-toolbar');
            body.style.setProperty(
                '--comic-pdf-toolbar-height',
                `${pdfToolbar?.getBoundingClientRect().height || 0}px`
            );
        } else {
            body.style.removeProperty('--comic-pdf-toolbar-height');
        }
    }

    const image = surface.querySelector('img');
    if (image) {
        image.style.width = `${comicZoomScale * 100}%`;
        image.style.maxWidth = zoomed ? 'none' : '100%';
        image.style.height = 'auto';
        image.style.display = 'block';
        image.style.margin = zoomed ? '0' : '0 auto';
        image.style.transform = '';
        image.style.transformOrigin = '';
        surface.style.transform = '';
    } else {
        const canvas = surface.querySelector('canvas');
        const spacer = canvas?.parentElement;
        if (canvas && spacer?.classList.contains('comic-pdf-canvas-spacer')) {
            const baseWidth = Number(canvas.dataset.baseWidth) || parseFloat(canvas.style.width) || 0;
            const baseHeight = Number(canvas.dataset.baseHeight) || parseFloat(canvas.style.height) || 0;
            spacer.style.width = `${baseWidth * comicZoomScale}px`;
            spacer.style.height = `${baseHeight * comicZoomScale}px`;
            spacer.style.margin = zoomed ? '0' : '0 auto 12px';
            canvas.style.transformOrigin = '0 0';
            canvas.style.transform = zoomed ? `scale(${comicZoomScale})` : '';
        }
    }
    surface.style.touchAction = zoomed ? 'pan-x pan-y' : 'pan-y';
    surface.style.scrollBehavior = 'auto';
    updateComicZoomLabels();
}

function setComicZoom(scale, clientX = null, clientY = null) {
    const surface = activeComicZoomSurface();
    if (!currentReaderIsComic || !surface) return;
    const nextScale = Math.max(1, Math.min(3, scale));
    if (nextScale === 1) {
        resetComicZoom();
        return;
    }
    const body = document.getElementById('reader-body');
    const media = surface.querySelector('img, canvas');
    if (nextScale !== comicZoomScale) {
        const rect = media?.getBoundingClientRect() || surface.getBoundingClientRect();
        const viewport = surface.getBoundingClientRect();
        if (nextScale > 1 && comicZoomScale === 1 && body) {
            comicZoomBaseScrollPosition = { left: body.scrollLeft, top: body.scrollTop };
        }
        const focalX = clientX ?? (viewport.left + surface.clientWidth / 2);
        const focalY = clientY ?? (viewport.top + surface.clientHeight / 2);
        const ratio = nextScale / comicZoomScale;
        const nextScrollLeft = surface.scrollLeft + (focalX - rect.left) * (ratio - 1);
        const nextScrollTop = surface.scrollTop + (focalY - rect.top) * (ratio - 1);
        comicZoomScale = nextScale;
        applyComicZoomTransform(surface);
        surface.scrollLeft = Math.max(0, Math.min(surface.scrollWidth - surface.clientWidth, nextScrollLeft));
        surface.scrollTop = Math.max(0, Math.min(surface.scrollHeight - surface.clientHeight, nextScrollTop));
        if (body) {
            body.scrollLeft = 0;
            body.scrollTop = 0;
        }
        return;
    }
    applyComicZoomTransform(surface);
}

function resetComicZoom() {
    const surface = comicZoomSurface;
    const wasZoomed = comicZoomScale > 1;
    comicZoomScale = 1;
    if (surface?.isConnected) {
        surface.scrollLeft = 0;
        surface.scrollTop = 0;
        applyComicZoomTransform(surface);
    } else {
        document.getElementById('reader-body')?.removeAttribute('data-comic-zoomed');
    }
    if (wasZoomed && comicZoomBaseScrollPosition) {
        const body = document.getElementById('reader-body');
        if (body) {
            body.scrollLeft = comicZoomBaseScrollPosition.left;
            body.scrollTop = comicZoomBaseScrollPosition.top;
        }
    }
    comicZoomBaseScrollPosition = null;
    comicZoomSurface = null;
    comicZoomPageIndex = -1;
    updateComicZoomLabels();
}

function createComicZoomControls() {
    const controls = document.createElement('div');
    controls.className = 'comic-zoom-controls';
    controls.setAttribute('aria-label', 'Comic zoom controls');
    controls.innerHTML = `
        <button type="button" data-comic-zoom="out" aria-label="Zoom out">−</button>
        <button type="button" data-comic-zoom="reset" aria-label="Reset comic zoom">100%</button>
        <button type="button" data-comic-zoom="in" aria-label="Zoom in">+</button>
    `;
    return controls;
}

document.addEventListener('click', event => {
    const button = event.target.closest('[data-comic-zoom]');
    if (!button || !currentReaderIsComic) return;
    const action = button.dataset.comicZoom;
    if (action === 'in') setComicZoom(comicZoomScale + 0.25);
    else if (action === 'out') setComicZoom(comicZoomScale - 0.25);
    else resetComicZoom();
});

document.getElementById('reader-body')?.addEventListener('touchstart', event => {
    if (!currentReaderIsComic) return;
    if (event.touches.length >= 2) {
        const surface = event.target.closest('.comic-page-surface');
        if (!surface) return;
        event.preventDefault();
        comicZoomGestureOccurred = true;
        const first = event.touches[0];
        const second = event.touches[1];
        comicPinchStart = {
            distance: Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY),
            scale: comicZoomScale,
            surface
        };
    }
}, { passive: false });

document.getElementById('reader-body')?.addEventListener('touchmove', event => {
    if (!currentReaderIsComic) return;
    if (event.touches.length >= 2 && comicPinchStart) {
        event.preventDefault();
        const first = event.touches[0];
        const second = event.touches[1];
        const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
        const centerX = (first.clientX + second.clientX) / 2;
        const centerY = (first.clientY + second.clientY) / 2;
        setComicZoom(comicPinchStart.scale * distance / Math.max(1, comicPinchStart.distance), centerX, centerY);
    }
}, { passive: false });

document.getElementById('reader-body')?.addEventListener('touchend', event => {
    if (!currentReaderIsComic) return;
    if (!event.touches.length) {
        comicPinchStart = null;
        if (comicZoomGestureOccurred) {
            comicZoomGestureOccurred = false;
            comicLastTap = null;
            return;
        }
        const touch = event.changedTouches[0];
        if (!touch) return;
        const now = Date.now();
        if (comicLastTap && now - comicLastTap.time < 320 &&
            Math.hypot(touch.clientX - comicLastTap.x, touch.clientY - comicLastTap.y) < 32) {
            event.preventDefault();
            setComicZoom(comicZoomScale > 1 ? 1 : 2.2, touch.clientX, touch.clientY);
            comicLastTap = null;
        } else {
            comicLastTap = { time: now, x: touch.clientX, y: touch.clientY };
        }
    }
}, { passive: false });

document.getElementById('reader-body')?.addEventListener('dblclick', event => {
    if (!currentReaderIsComic || !event.target.closest('.comic-page-surface')) return;
    event.preventDefault();
    setComicZoom(comicZoomScale > 1 ? 1 : 2.2, event.clientX, event.clientY);
});

document.getElementById('reader-body')?.addEventListener('pointerdown', event => {
    if (!currentReaderIsComic || event.pointerType !== 'mouse' || comicZoomScale <= 1 ||
        !event.target.closest('.comic-page-surface')) return;
    event.preventDefault();
    comicMousePanStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
});

document.getElementById('reader-body')?.addEventListener('pointermove', event => {
    if (!comicMousePanStart || comicMousePanStart.id !== event.pointerId) return;
    const surface = comicZoomSurface;
    if (surface?.isConnected && comicZoomScale > 1) {
        surface.scrollLeft -= event.clientX - comicMousePanStart.x;
        surface.scrollTop -= event.clientY - comicMousePanStart.y;
    }
    comicMousePanStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
});

document.getElementById('reader-body')?.addEventListener('pointerup', event => {
    if (comicMousePanStart?.id === event.pointerId) comicMousePanStart = null;
});

document.getElementById('download-original-book-btn')?.addEventListener('click', async () => {
    const downloadWindow = window.open('about:blank', '_blank');
    if (!downloadWindow) {
        alert('Allow pop-ups to download the original book.');
        return;
    }
    downloadWindow.opener = null;
    try {
        const activeSupabase = window.supabaseClient || supabaseClient;
        const { data: { session } } = await activeSupabase.auth.getSession();
        if (!session?.access_token) throw new Error('Sign in to download the original book.');

        const response = await fetch(
            `${BACKEND_API_BASE_URL}/works/${encodeURIComponent(window.currentwork.id)}/source-download`,
            { headers: { Authorization: `Bearer ${session.access_token}` } }
        );
        const { downloadUrl } = await readBackendApiResponse(response, 'Prepare book download');
        downloadWindow.location.replace(downloadUrl);
    } catch (error) {
        downloadWindow.close();
        alert(error.message || 'Could not prepare the book download.');
    }
});

async function openReaderForWork(work, options = {}) {
    const { sessionId: openSessionId, cleanupPromise } = invalidateR2ComicReaderSession();
    clearNonComicPageFlip();
    await cleanupPromise;
    if (openSessionId !== r2ComicReaderSessionId) return;
    await flushReadingProgress();
    if (openSessionId !== r2ComicReaderSessionId) return;
    window.currentwork = work;
    window.currentWork = work;
    currentReaderWork = work;
    currentReaderIsComic = String(work.category || '').toLowerCase() === 'comic';
    if (currentReaderIsComic) currentChapterIndex = 0;
    currentComicPageCount = 0;
    lastRenderedProgressWorkId = null;
    lastRenderedProgressChapterIndex = null;
    resetComicZoom();
    exitReaderFullScreen();
    const downloadOriginalButton = document.getElementById('download-original-book-btn');
    if (downloadOriginalButton) downloadOriginalButton.hidden = !work.source_file_path;
    trackEvent('view_book', {
        book_id: work.id,
        book_title: work.title,
        category: work.category
    });

    catalogView.classList.add('hidden');
    readerView.classList.remove('hidden');
    document.querySelector('header')?.classList.add('hidden');
    window.scrollTo(0, 0);
    document.getElementById('reader-book-title').textContent = work.title;

    const readerBody = document.getElementById('reader-body');
    readerView.querySelector('.comic-page-toolbar')?.remove();

    readerBody.style.textAlign = 'left';
    readerBody.style.overflowY = '';
    readerBody.style.maxHeight = '';
    readerBody.style.paddingTop = '';
    readerBody.classList.toggle('comic-reader-body', currentReaderIsComic);
    readerBody.classList.toggle('non-comic-reader-body', !currentReaderIsComic);
    readerView.classList.toggle('reader-comic-mode', currentReaderIsComic);
    document.querySelector('#fullscreen-reader-controls .comic-zoom-controls').hidden = !currentReaderIsComic;
    document.getElementById('reader-preferences-btn').hidden = currentReaderIsComic;
    document.getElementById('fullscreen-preferences-btn').hidden = currentReaderIsComic;
    const readerBookmarkBtn = document.getElementById('reader-bookmark-btn');
    if (readerBookmarkBtn) {
        readerBookmarkBtn.onclick = () => toggleBookmark(
            work.id,
            currentReaderIsComic
                ? work.title
                : document.getElementById('reader-chapter-title')?.textContent || work.title,
            work.category || 'Story',
            currentChapterIndex,
            getCurrentReaderPageNumber()
        );
    }
    if (currentReaderIsComic) {
        clearNonComicHorizontalLayout();
        readerBody.style.scrollBehavior = '';
        delete readerBody.dataset.readingLayout;
    } else {
        applyNonComicReadingLayout(currentReadingLayout);
    }
    readerBody.innerHTML = currentReaderIsComic ? '<p>Loading comic...</p>' : '<p>Loading content...</p>';

    let resumeAtProgress = options.resumeProgress || await loadReadingProgress(work);
    if (openSessionId !== r2ComicReaderSessionId) return;
    let startingFromBeginning = false;
    const shouldPromptToResume = !options.resumeProgress && resumeAtProgress &&
        (Number(resumeAtProgress.chapter_index) > 0 || Number(resumeAtProgress.page_number) > 1);
    if (shouldPromptToResume) {
        const shouldContinue = await promptToResumeReading(work, resumeAtProgress);
        if (openSessionId !== r2ComicReaderSessionId) return;
        if (!shouldContinue) {
            resumeAtProgress = null;
            startingFromBeginning = true;
        }
    }

    const isComic = currentReaderIsComic;

    const chapterTitleEl = document.getElementById('reader-chapter-title');
    const chapterNavigation = document.querySelector('#reader-view .reader-top-chrome > .chapter-nav');

    if (isComic) {
        if (chapterTitleEl) chapterTitleEl.style.display = 'none';
        if (chapterNavigation) chapterNavigation.style.display = 'none';
        readerBody.style.paddingTop = '0px';
        readerBody.style.marginTop = '0px';
    } else {
        if (chapterTitleEl) chapterTitleEl.style.display = '';
        if (chapterNavigation) chapterNavigation.style.display = '';
        readerBody.style.marginTop = '';
    }

    if (isComic) {
        const activeSupabase = window.supabaseClient || supabaseClient;

        const { data: pages, error: pagesError } = await activeSupabase
            .from('comic_pages')
            .select('image_url, page_number')
            .eq('book_id', work.id)
            .order('page_number', { ascending: true });

        if (openSessionId !== r2ComicReaderSessionId) return;
        if (pagesError || !pages?.length) {
            if (!pagesError && work.source_file_provider === 'r2' && work.source_file_type === 'pdf') {
                try {
                    const backendOrigin = BACKEND_API_BASE_URL.replace(/\/api\/?$/, '');
                    readerBody.innerHTML = '';
                    readerBody.style.overflowY = 'auto';
                    readerBody.style.maxHeight = '';
                    readerBody.style.textAlign = 'center';

                    const toolbar = document.createElement('div');
                    toolbar.className = 'comic-pdf-toolbar';
                    toolbar.style.cssText = 'display:flex; align-items:center; justify-content:center; gap:12px; padding:8px; background:var(--card-bg, #1e1e1e); border-bottom:1px solid rgba(128,128,128,.35);';
                    const previousButton = document.createElement('button');
                    previousButton.type = 'button';
                    previousButton.textContent = 'Previous';
                    const pageIndicator = document.createElement('span');
                    pageIndicator.setAttribute('aria-live', 'polite');
                    const nextButton = document.createElement('button');
                    nextButton.type = 'button';
                    nextButton.textContent = 'Next';
                    toolbar.append(createComicZoomControls());
                    toolbar.prepend(previousButton, pageIndicator, nextButton);
                    const canvas = document.createElement('canvas');
                    canvas.setAttribute('aria-label', `${work.title} comic page`);
                    canvas.style.cssText = 'display:block; width:auto; max-width:none; height:auto; background:#fff; pointer-events:none; position:absolute; left:0; top:0; transform-origin:0 0; z-index:0;';
                    const pageStatus = document.createElement('p');
                    pageStatus.setAttribute('role', 'status');
                    const retryButton = document.createElement('button');
                    retryButton.type = 'button';
                    retryButton.textContent = 'Retry page';
                    retryButton.hidden = true;
                    const canvasSurface = document.createElement('div');
                    canvasSurface.className = 'comic-page-surface';
                    const canvasSpacer = document.createElement('div');
                    canvasSpacer.className = 'comic-pdf-canvas-spacer';
                    canvasSurface.appendChild(canvasSpacer);
                    canvasSpacer.appendChild(canvas);
                    readerBody.append(toolbar, canvasSurface, pageStatus, retryButton);

                    const sidePreviousButton = document.getElementById('page-left-btn');
                    const sideNextButton = document.getElementById('page-right-btn');
                    const sideNavigation = sidePreviousButton?.parentElement;
                    const originalSideNavigationStyle = sideNavigation?.getAttribute('style') ?? null;
                    const originalSideButtonStates = [sidePreviousButton, sideNextButton].map(button => ({
                        button,
                        style: button?.getAttribute('style') ?? null,
                        disabled: button?.disabled
                    }));
                    if (sideNavigation) {
                        sideNavigation.style.position = 'relative';
                        sideNavigation.style.zIndex = '10';
                    }
                    [sidePreviousButton, sideNextButton].forEach(button => {
                        if (button) {
                            button.style.position = 'relative';
                            button.style.zIndex = '11';
                            button.style.pointerEvents = 'auto';
                        }
                    });

                    function restoreSideNavigation() {
                        if (sideNavigation) {
                            if (originalSideNavigationStyle === null) sideNavigation.removeAttribute('style');
                            else sideNavigation.setAttribute('style', originalSideNavigationStyle);
                        }
                        originalSideButtonStates.forEach(({ button, style, disabled }) => {
                            if (!button) return;
                            if (style === null) button.removeAttribute('style');
                            else button.setAttribute('style', style);
                            button.disabled = disabled;
                        });
                    }

                    const lastPageKey = `r2-comic-last-page:${work.id}`;
                    let savedLegacyPage = 1;
                    try {
                        savedLegacyPage = Number(localStorage.getItem(`r2-comic-last-page:${work.id}`)) || 1;
                    } catch (error) {
                        console.warn('Could not restore the previous comic page:', error);
                    }
                    let activePageNumber = startingFromBeginning
                        ? 1
                        : Math.max(1, Number(resumeAtProgress?.page_number) || savedLegacyPage);
                    let hasNavigatedComic = false;
                    try {
                        const savedPage = Number(localStorage.getItem(lastPageKey));
                        if (!resumeAtProgress && !startingFromBeginning &&
                            Number.isSafeInteger(savedPage) && savedPage > 0) {
                            activePageNumber = savedPage;
                        }
                    } catch (error) {
                        console.warn('Could not restore the last-read comic page:', error);
                    }
                    let pageRenderId = 0;
                    let pdfDocument;
                    let pdfLoadingTask;
                    let pdfjs;
                    let pdfPageCount = 0;
                    let loadingTaskPageRenderId = pageRenderId;
                    let renderTask;
                    let navigating = false;
                    let disposed = false;
                    let prefetchJob = null;
                    let renderedPageNumber = null;
                    let isLoading = true;
                    let isRendering = false;
                    let isPrefetching = false;
                    let pageLoadFailed = false;
                    let lastLoadedBytes = 0;
                    const progressWatchers = new Set();
                    const activeFetchControllers = new Set();
                    const sessionUrlKey = `${R2_COMIC_URL_CACHE_PREFIX}${work.id}`;
                    const stallTimeoutMs = 60 * 1000;

                    function isCurrentOperation(expectedPageRenderId = pageRenderId) {
                        return !disposed &&
                            openSessionId === r2ComicReaderSessionId &&
                            expectedPageRenderId === pageRenderId;
                    }

                    function receivedMegabytes(bytes) {
                        return `${(bytes / (1024 * 1024)).toFixed(1)} MB received`;
                    }

                    function clearComicCanvas() {
                        canvas.width = 0;
                        canvas.height = 0;
                    }

                    function waitForPdfOperation(promise, expectedPageRenderId, operation) {
                        return new Promise((resolve, reject) => {
                            let settled = false;
                            let timeoutId;
                            const finish = (callback, value) => {
                                if (settled) return;
                                settled = true;
                                clearTimeout(timeoutId);
                                progressWatchers.delete(resetStallTimer);
                                callback(value);
                            };
                            const resetStallTimer = () => {
                                if (settled || !isCurrentOperation(expectedPageRenderId)) return;
                                clearTimeout(timeoutId);
                                timeoutId = setTimeout(() => {
                                    const error = new Error(
                                        `The comic PDF ${operation} stalled for 60 seconds without receiving bytes.`
                                    );
                                    error.code = 'R2_COMIC_STALL_TIMEOUT';
                                    finish(reject, error);
                                }, stallTimeoutMs);
                            };
                            resetStallTimer();
                            progressWatchers.add(resetStallTimer);
                            Promise.resolve(promise).then(
                                value => finish(resolve, value),
                                error => finish(reject, error)
                            );
                        });
                    }

                    function bindLoadingTaskToPageRender(expectedPageRenderId) {
                        loadingTaskPageRenderId = expectedPageRenderId;
                    }

                    async function ensurePdfJs(expectedPageRenderId) {
                        if (!isCurrentOperation(expectedPageRenderId)) return false;
                        if (!pdfjs) {
                            pdfjs = await import(`${backendOrigin}/pdfjs/pdf.mjs`);
                            if (!isCurrentOperation(expectedPageRenderId)) return false;
                            pdfjs.GlobalWorkerOptions.workerSrc = `${backendOrigin}/pdfjs/pdf.worker.mjs`;
                        }
                        return true;
                    }

                    function isExpiredSignedUrlError(error) {
                        return error?.status === 403 ||
                            error?.response?.status === 403 ||
                            /\b403\b/.test(String(error?.message || ''));
                    }

                    async function getSignedComicPdfUrl(
                        forceRefresh = false,
                        expectedPageRenderId = pageRenderId
                    ) {
                        if (!isCurrentOperation(expectedPageRenderId)) return null;
                        if (!forceRefresh) {
                            try {
                                const cached = JSON.parse(sessionStorage.getItem(sessionUrlKey) || 'null');
                                if (cached?.url && Number.isFinite(cached.expiresAt) &&
                                    Date.now() < cached.expiresAt - 2 * 60 * 1000) {
                                    return cached.url;
                                }
                            } catch (error) {
                                console.warn('Could not read the cached comic PDF URL:', error);
                            }
                        }
                        if (forceRefresh) {
                            try {
                                sessionStorage.removeItem(sessionUrlKey);
                            } catch (error) {
                                console.warn('Could not invalidate the cached comic PDF URL:', error);
                            }
                        }
                        const { data: { session } } = await activeSupabase.auth.getSession();
                        if (!session?.access_token) {
                            throw new Error('Sign in to view this comic PDF.');
                        }
                        if (!isCurrentOperation(expectedPageRenderId)) return null;
                        const controller = new AbortController();
                        activeFetchControllers.add(controller);
                        const requestTimeoutId = setTimeout(() => controller.abort(), stallTimeoutMs);
                        try {
                            const response = await fetch(
                                `${BACKEND_API_BASE_URL}/works/${encodeURIComponent(work.id)}/comic-pdf-view`,
                                {
                                    headers: { Authorization: `Bearer ${session.access_token}` },
                                    signal: controller.signal
                                }
                            );
                            if (!isCurrentOperation(expectedPageRenderId)) return null;
                            const { viewUrl, expiresIn } = await readBackendApiResponse(
                                response,
                                'Prepare comic PDF'
                            );
                            if (!isCurrentOperation(expectedPageRenderId)) return null;
                            try {
                                sessionStorage.setItem(sessionUrlKey, JSON.stringify({
                                    url: viewUrl,
                                    expiresAt: Date.now() + expiresIn * 1000
                                }));
                            } catch (error) {
                                console.warn('Could not cache the comic PDF URL for this session:', error);
                            }
                            return viewUrl;
                        } finally {
                            clearTimeout(requestTimeoutId);
                            activeFetchControllers.delete(controller);
                        }
                    }

                    async function loadComicPdf(
                        forceRefresh = false,
                        retryExpiredUrl = true,
                        expectedPageRenderId = pageRenderId
                    ) {
                        if (!isCurrentOperation(expectedPageRenderId)) return false;
                        isLoading = true;
                        pageStatus.textContent = 'Loading comic...';
                        updatePageNavigation(expectedPageRenderId);
                        if (!await ensurePdfJs(expectedPageRenderId) ||
                            !isCurrentOperation(expectedPageRenderId)) return false;
                        const viewUrl = await getSignedComicPdfUrl(forceRefresh, expectedPageRenderId);
                        if (!viewUrl || !isCurrentOperation(expectedPageRenderId)) return false;
                        const loadingTask = pdfjs.getDocument({
                            url: viewUrl,
                            disableRange: false,
                            disableAutoFetch: true,
                            disableStream: false,
                            rangeChunkSize: 524288
                        });
                        pdfLoadingTask = loadingTask;
                        loadingTaskPageRenderId = expectedPageRenderId;
                        lastLoadedBytes = 0;
                        loadingTask.onProgress = progress => {
                            if (!isCurrentOperation(loadingTaskPageRenderId) ||
                                pdfLoadingTask !== loadingTask) return;
                            const loaded = Number(progress?.loaded) || 0;
                            if (loaded > 0 && loaded !== lastLoadedBytes) {
                                lastLoadedBytes = loaded;
                                progressWatchers.forEach(reset => reset());
                                pageStatus.textContent = isLoading
                                    ? `Loading comic... ${receivedMegabytes(loaded)}`
                                    : isPrefetching
                                        ? `Loading page ${activePageNumber + 1} of ${pdfDocument?.numPages || '?'}... ${receivedMegabytes(loaded)}`
                                        : `Loading page ${activePageNumber} of ${pdfDocument?.numPages || '?'}... ${receivedMegabytes(loaded)}`;
                            }
                        };
                        try {
                            const loadedDocument = await waitForPdfOperation(
                                loadingTask.promise,
                                expectedPageRenderId,
                                'document loading'
                            );
                            if (!isCurrentOperation(expectedPageRenderId) ||
                                pdfLoadingTask !== loadingTask) {
                                if (pdfLoadingTask === loadingTask) {
                                    pdfLoadingTask = null;
                                    await loadingTask.destroy();
                                }
                                return false;
                            }
                            pdfDocument = loadedDocument;
                            pdfPageCount = loadedDocument.numPages;
                            currentComicPageCount = loadedDocument.numPages;
                            isLoading = false;
                            return true;
                        } catch (error) {
                            if (pdfLoadingTask !== loadingTask) return false;
                            pdfLoadingTask = null;
                            pdfDocument = null;
                            isLoading = false;
                            await loadingTask.destroy().catch(destroyError => {
                                console.warn('Could not destroy the stalled comic PDF loading task:', destroyError);
                            });
                            if (!isCurrentOperation(expectedPageRenderId)) return false;
                            if (retryExpiredUrl && isExpiredSignedUrlError(error)) {
                                return loadComicPdf(true, false, expectedPageRenderId);
                            }
                            throw error;
                        }
                    }

                    function updatePageNavigation(expectedPageRenderId = pageRenderId) {
                        if (!isCurrentOperation(expectedPageRenderId)) return;
                        const pageCount = pdfDocument?.numPages || pdfPageCount;
                        const hasPageCount = pageCount > 0;
                        previousButton.disabled = navigating || !hasPageCount || activePageNumber <= 1;
                        nextButton.disabled = navigating || !hasPageCount ||
                            activePageNumber >= pageCount;
                        if (sidePreviousButton) sidePreviousButton.disabled = previousButton.disabled;
                        if (sideNextButton) sideNextButton.disabled = nextButton.disabled;
                        pageIndicator.textContent = isLoading
                            ? 'Loading comic...'
                            : pageLoadFailed
                                ? `Page ${activePageNumber} failed to load`
                                : hasPageCount && renderedPageNumber === activePageNumber && !isRendering
                                ? `Page ${activePageNumber} of ${pageCount}`
                                : hasPageCount
                                    ? `Loading page ${activePageNumber} of ${pageCount}...`
                                    : `Page ${activePageNumber} not loaded`;
                    }

                    function canvasSizeForPage(page, targetCanvas) {
                        const baseViewport = page.getViewport({ scale: 1 });
                        const maxWidth = Math.max(280, (readerBody.clientWidth || 800) - 24);
                        const viewport = page.getViewport({
                            scale: Math.min(maxWidth / baseViewport.width, 1.5)
                        });
                        const outputScale = Math.min(window.devicePixelRatio || 1, 1.5);
                        targetCanvas.width = Math.floor(viewport.width * outputScale);
                        targetCanvas.height = Math.floor(viewport.height * outputScale);
                        targetCanvas.dataset.baseWidth = String(Math.floor(viewport.width));
                        targetCanvas.dataset.baseHeight = String(Math.floor(viewport.height));
                        targetCanvas.style.width = `${targetCanvas.dataset.baseWidth}px`;
                        targetCanvas.style.height = `${targetCanvas.dataset.baseHeight}px`;
                        canvasSpacer.style.width = targetCanvas.style.width;
                        canvasSpacer.style.height = targetCanvas.style.height;
                        return {
                            viewport,
                            outputScale,
                            cssWidth: Math.floor(viewport.width),
                            cssHeight: Math.floor(viewport.height)
                        };
                    }

                    async function drawCachedPage(pageNumber, expectedPageRenderId = pageRenderId) {
                        let cachedPage;
                        try {
                            cachedPage = await getCachedR2ComicPage(work.id, pageNumber);
                        } catch (error) {
                            console.warn('Could not read the rendered comic page cache:', error);
                            return false;
                        }
                        if (!cachedPage || !isCurrentOperation(expectedPageRenderId)) return false;

                        let bitmap;
                        try {
                            bitmap = await createImageBitmap(cachedPage.blob);
                            if (!isCurrentOperation(expectedPageRenderId)) return false;
                            const maxWidth = Math.max(280, (readerBody.clientWidth || 800) - 24);
                            const scale = Math.min(1, maxWidth / (cachedPage.cssWidth || bitmap.width));
                            canvas.width = bitmap.width;
                            canvas.height = bitmap.height;
                            canvas.dataset.baseWidth = String(Math.floor((cachedPage.cssWidth || bitmap.width) * scale));
                            canvas.dataset.baseHeight = String(Math.floor((cachedPage.cssHeight || bitmap.height) * scale));
                            canvas.style.width = `${canvas.dataset.baseWidth}px`;
                            canvas.style.height = `${canvas.dataset.baseHeight}px`;
                            canvasSpacer.style.width = canvas.style.width;
                            canvasSpacer.style.height = canvas.style.height;
                            canvas.getContext('2d', { alpha: false }).drawImage(bitmap, 0, 0);
                            return true;
                        } catch (error) {
                            console.warn('Could not decode the cached comic page:', error);
                            return false;
                        } finally {
                            bitmap?.close();
                        }
                    }

                    async function renderPageToCanvas(
                        pageNumber,
                        targetCanvas,
                        job = null,
                        expectedPageRenderId = pageRenderId
                    ) {
                        if (!isCurrentOperation(expectedPageRenderId) || !pdfDocument) return null;
                        const documentForPage = pdfDocument;
                        const page = await waitForPdfOperation(
                            documentForPage.getPage(pageNumber),
                            expectedPageRenderId,
                            `page ${pageNumber} request`
                        );
                        let currentRenderTask;
                        try {
                            if (!page || !isCurrentOperation(expectedPageRenderId) ||
                                job?.cancelled || documentForPage !== pdfDocument) return null;
                            const { viewport, outputScale, cssWidth, cssHeight } =
                                canvasSizeForPage(page, targetCanvas);
                            currentRenderTask = page.render({
                                canvasContext: targetCanvas.getContext('2d', { alpha: false }),
                                viewport,
                                transform: outputScale === 1
                                    ? null
                                    : [outputScale, 0, 0, outputScale, 0, 0]
                            });
                            if (job) job.renderTask = currentRenderTask;
                            else renderTask = currentRenderTask;
                            try {
                                await waitForPdfOperation(
                                    currentRenderTask.promise,
                                    expectedPageRenderId,
                                    `page ${pageNumber} rendering`
                                );
                            } catch (error) {
                                if (error?.code === 'R2_COMIC_STALL_TIMEOUT') {
                                    currentRenderTask.cancel();
                                    try {
                                        await currentRenderTask.promise;
                                    } catch (cancelError) {
                                        if (cancelError?.name !== 'RenderingCancelledException') throw cancelError;
                                    }
                                }
                                throw error;
                            }
                            if (!isCurrentOperation(expectedPageRenderId) || job?.cancelled ||
                                documentForPage !== pdfDocument) return null;
                            const blob = await canvasToR2ComicPageBlob(targetCanvas);
                            if (!isCurrentOperation(expectedPageRenderId) || job?.cancelled ||
                                documentForPage !== pdfDocument) return null;
                            return { blob, cssWidth, cssHeight };
                        } finally {
                            if (job?.renderTask === currentRenderTask) job.renderTask = null;
                            if (renderTask === currentRenderTask) renderTask = null;
                            page.cleanup();
                        }
                    }

                    async function cancelPrefetch(destroyDocument = false) {
                        const job = prefetchJob;
                        if (!job) return;
                        job.cancelled = true;
                        job.renderTask?.cancel();
                        isPrefetching = false;
                        if (destroyDocument) {
                            try {
                                await destroyComicPdf();
                            } catch (error) {
                                console.warn('Could not destroy the comic PDF while stopping prefetch:', error);
                            }
                        }
                        try {
                            await job.promise;
                        } catch (error) {
                            if (!job.cancelled || error?.name !== 'RenderingCancelledException') {
                                console.warn('Comic page prefetch ended early:', error);
                            }
                        }
                        if (prefetchJob === job) prefetchJob = null;
                    }

                    async function prefetchNextPage(
                        expectedPageRenderId = pageRenderId,
                        retryExpiredUrl = true
                    ) {
                        if (!isCurrentOperation(expectedPageRenderId) || !pdfDocument ||
                            activePageNumber >= pdfDocument.numPages ||
                            renderedPageNumber !== activePageNumber || isRendering) return;
                        const pageNumber = activePageNumber + 1;
                        if (prefetchJob?.pageNumber === pageNumber) return prefetchJob.promise;
                        await cancelPrefetch(true);
                        if (!isCurrentOperation(expectedPageRenderId)) return;
                        if (!pdfDocument) {
                            const loaded = await loadComicPdf(false, true, expectedPageRenderId);
                            if (!loaded || !isCurrentOperation(expectedPageRenderId)) return;
                        }
                        try {
                            if (await getCachedR2ComicPage(work.id, pageNumber)) return;
                        } catch (error) {
                            console.warn('Could not check the rendered comic page cache:', error);
                        }
                        if (!isCurrentOperation(expectedPageRenderId)) return;

                        const job = {
                            pageNumber,
                            sessionId: openSessionId,
                            pageRenderId: expectedPageRenderId,
                            cancelled: false,
                            renderTask: null,
                            promise: null
                        };
                        const offscreenCanvas = document.createElement('canvas');
                        prefetchJob = job;
                        isPrefetching = true;
                        job.promise = (async () => {
                            try {
                                let rendered;
                                try {
                                    rendered = await renderPageToCanvas(
                                        pageNumber,
                                        offscreenCanvas,
                                        job,
                                        expectedPageRenderId
                                    );
                                } catch (error) {
                                    if (job.cancelled || !isCurrentOperation(expectedPageRenderId)) throw error;
                                    if (!retryExpiredUrl || !isExpiredSignedUrlError(error)) throw error;
                                    await destroyComicPdf();
                                    if (!isCurrentOperation(expectedPageRenderId)) return;
                                    const loaded = await loadComicPdf(true, false, expectedPageRenderId);
                                    if (!loaded || !isCurrentOperation(expectedPageRenderId) || job.cancelled) return;
                                    rendered = await renderPageToCanvas(
                                        pageNumber,
                                        offscreenCanvas,
                                        job,
                                        expectedPageRenderId
                                    );
                                }
                                if (rendered && !job.cancelled && isCurrentOperation(expectedPageRenderId) &&
                                    activePageNumber + 1 === pageNumber) {
                                    try {
                                        await cacheR2ComicPage(
                                            work.id,
                                            pageNumber,
                                            rendered.blob,
                                            rendered.cssWidth,
                                            rendered.cssHeight
                                        );
                                    } catch (error) {
                                        console.warn('Could not cache the prefetched comic page:', error);
                                    }
                                }
                            } catch (error) {
                                if (job.cancelled && error?.name === 'RenderingCancelledException') return;
                                if (job.cancelled || !isCurrentOperation(expectedPageRenderId)) {
                                    if (error?.name !== 'RenderingCancelledException') {
                                        console.warn('Cancelled comic page prefetch failed:', error);
                                    }
                                    return;
                                }
                                console.warn('Could not prefetch the next comic page:', error);
                                try {
                                    await destroyComicPdf();
                                } catch (destroyError) {
                                    console.warn('Could not stop the stalled comic PDF prefetch:', destroyError);
                                }
                                if (isCurrentOperation(expectedPageRenderId)) updatePageNavigation(expectedPageRenderId);
                            } finally {
                                offscreenCanvas.width = 0;
                                offscreenCanvas.height = 0;
                                if (prefetchJob === job) prefetchJob = null;
                                if (job.sessionId === r2ComicReaderSessionId &&
                                    job.pageRenderId === pageRenderId) isPrefetching = false;
                            }
                        })();
                        return job.promise;
                    }

                    async function cleanupActivePage() {
                        if (renderTask) {
                            const task = renderTask;
                            renderTask = null;
                            task.cancel();
                            try {
                                await task.promise;
                            } catch (error) {
                                if (error?.name !== 'RenderingCancelledException') throw error;
                            }
                        }
                        canvas.width = 0;
                        canvas.height = 0;
                    }

                    async function destroyComicPdf() {
                        const loadingTask = pdfLoadingTask;
                        const documentToDestroy = pdfDocument;
                        pdfLoadingTask = null;
                        pdfDocument = null;
                        loadingTaskPageRenderId = -1;
                        isLoading = false;
                        if (loadingTask) await loadingTask.destroy();
                        else if (documentToDestroy) await documentToDestroy.destroy();
                    }

                    async function cleanupComicPdfReader() {
                        disposed = true;
                        pageRenderId++;
                        isLoading = false;
                        isRendering = false;
                        isPrefetching = false;
                        pageLoadFailed = false;
                        navigating = false;
                        pdfPageCount = 0;
                        activeFetchControllers.forEach(controller => controller.abort());
                        activeFetchControllers.clear();
                        const pendingPrefetch = prefetchJob;
                        if (pendingPrefetch) {
                            pendingPrefetch.cancelled = true;
                            pendingPrefetch.renderTask?.cancel();
                        }
                        const pendingRender = renderTask;
                        renderTask = null;
                        pendingRender?.cancel();
                        clearComicCanvas();
                        try {
                            await destroyComicPdf();
                        } finally {
                            try {
                                await Promise.allSettled([
                                    pendingPrefetch?.promise,
                                    pendingRender?.promise
                                ].filter(Boolean));
                            } finally {
                                prefetchJob = null;
                                restoreSideNavigation();
                            }
                        }
                    }

                    async function showPageLoadFailure(error, expectedPageRenderId) {
                        if (!isCurrentOperation(expectedPageRenderId)) return;
                        console.error('Could not render R2 comic PDF page:', error);
                        isLoading = false;
                        isRendering = false;
                        isPrefetching = false;
                        navigating = true;
                        renderedPageNumber = null;
                        pageLoadFailed = true;
                        clearComicCanvas();
                        pageStatus.textContent = 'Failed to load page. Tap to retry.';
                        retryButton.hidden = false;
                        updatePageNavigation(expectedPageRenderId);
                        try {
                            await cancelPrefetch(true);
                            if (!isCurrentOperation(expectedPageRenderId)) return;
                            await cleanupActivePage();
                            if (!isCurrentOperation(expectedPageRenderId)) return;
                            await destroyComicPdf();
                        } catch (cleanupError) {
                            console.warn('Could not clean up the failed comic page request:', cleanupError);
                        }
                        if (isCurrentOperation(expectedPageRenderId)) {
                            navigating = false;
                            clearComicCanvas();
                            updatePageNavigation(expectedPageRenderId);
                        }
                    }

                    async function retryCurrentComicPage() {
                        if (navigating || !isCurrentOperation()) return;
                        const sessionId = openSessionId;
                        const retryRenderId = ++pageRenderId;
                        bindLoadingTaskToPageRender(retryRenderId);
                        navigating = true;
                        isRendering = true;
                        renderedPageNumber = null;
                        pageLoadFailed = false;
                        clearComicCanvas();
                        retryButton.hidden = true;
                        pageStatus.textContent = `Loading page ${activePageNumber}...`;
                        updatePageNavigation(retryRenderId);
                        try {
                            await cancelPrefetch(true);
                            if (sessionId !== r2ComicReaderSessionId ||
                                !isCurrentOperation(retryRenderId)) return;
                            await destroyComicPdf();
                            if (!isCurrentOperation(retryRenderId)) return;
                            const loaded = await loadComicPdf(true, true, retryRenderId);
                            if (!isCurrentOperation(retryRenderId)) return;
                            if (!loaded) throw new Error('Could not reload the comic PDF.');
                            if (activePageNumber > pdfDocument.numPages) activePageNumber = 1;
                            await renderComicPage(activePageNumber);
                        } catch (error) {
                            if (isCurrentOperation()) await showPageLoadFailure(error, pageRenderId);
                        } finally {
                            if (isCurrentOperation()) {
                                navigating = false;
                                isRendering = false;
                                updatePageNavigation();
                            }
                        }
                    }

                    activeR2ComicPdfCleanup = cleanupComicPdfReader;
                    async function renderComicPage(pageNumber, retryExpiredUrl = true) {
                        if (!isCurrentOperation()) return;
                        resetComicZoom();
                        const renderId = ++pageRenderId;
                        const sessionId = openSessionId;
                        bindLoadingTaskToPageRender(renderId);
                        navigating = true;
                        isRendering = true;
                        renderedPageNumber = null;
                        pageLoadFailed = false;
                        clearComicCanvas();
                        retryButton.hidden = true;
                        pageStatus.textContent = `Loading page ${pageNumber}...`;
                        activePageNumber = pageNumber;
                        updatePageNavigation(renderId);
                        readerBody.scrollTo({ top: 0, behavior: 'smooth' });
                        let shouldPrefetch = false;
                        try {
                            if (prefetchJob) {
                                await cancelPrefetch(true);
                                if (!isCurrentOperation(renderId) || sessionId !== r2ComicReaderSessionId) return;
                            }
                            if (!pdfDocument) {
                                const loaded = await loadComicPdf(false, true, renderId);
                                if (!isCurrentOperation(renderId)) return;
                                if (!loaded) throw new Error('Could not load the comic PDF.');
                            }
                            pageStatus.textContent = `Loading page ${pageNumber} of ${pdfDocument.numPages}...`;
                            const cached = await drawCachedPage(pageNumber, renderId);
                            if (!isCurrentOperation(renderId)) return;
                            if (!cached) {
                                const rendered = await renderPageToCanvas(pageNumber, canvas, null, renderId);
                                if (!isCurrentOperation(renderId)) return;
                                if (!rendered) throw new Error(`Could not render comic page ${pageNumber}.`);
                                renderedPageNumber = pageNumber;
                                isRendering = false;
                                navigating = false;
                                updatePageNavigation(renderId);
                                try {
                                    await cacheR2ComicPage(
                                        work.id,
                                        pageNumber,
                                        rendered.blob,
                                        rendered.cssWidth,
                                        rendered.cssHeight
                                    );
                                } catch (error) {
                                    if (isCurrentOperation(renderId)) {
                                        console.warn('Could not cache the rendered comic page:', error);
                                    }
                                }
                            } else {
                                if (!isCurrentOperation(renderId)) return;
                                renderedPageNumber = pageNumber;
                                isRendering = false;
                                navigating = false;
                                updatePageNavigation(renderId);
                            }
                            if (!isCurrentOperation(renderId)) return;
                            try {
                                localStorage.setItem(lastPageKey, String(pageNumber));
                            } catch (error) {
                                console.warn('Could not save the last-read comic page:', error);
                            }
                            if (hasNavigatedComic) {
                                scheduleReadingProgressSave({
                                    pageNumber,
                                    totalPages: pdfDocument.numPages
                                });
                            }
                            pageStatus.textContent = `Page ${pageNumber} of ${pdfDocument.numPages}`;
                            shouldPrefetch = true;
                        } catch (error) {
                            if (!isCurrentOperation(renderId)) return;
                            if (error?.name === 'RenderingCancelledException') return;
                            if (retryExpiredUrl && isExpiredSignedUrlError(error)) {
                                pageStatus.textContent = 'Refreshing the secure PDF link...';
                                await cancelPrefetch(true);
                                if (!isCurrentOperation(renderId)) return;
                                await destroyComicPdf();
                                if (!isCurrentOperation(renderId)) return;
                                const loaded = await loadComicPdf(true, false, renderId);
                                if (!isCurrentOperation(renderId)) return;
                                if (!loaded) throw new Error('Could not reload the comic PDF.');
                                return renderComicPage(pageNumber, false);
                            }
                            throw error;
                        } finally {
                            if (isCurrentOperation(renderId)) {
                                isRendering = false;
                                navigating = false;
                                updatePageNavigation(renderId);
                                if (shouldPrefetch && renderedPageNumber === activePageNumber) {
                                    void prefetchNextPage(renderId).catch(error => {
                                        if (isCurrentOperation(renderId)) {
                                            console.warn('Could not prefetch the next comic page:', error);
                                        }
                                    });
                                }
                            }
                        }
                    }

                    async function navigateComicPage(direction) {
                        if (!isCurrentOperation()) return;
                        const pageNumber = activePageNumber + direction;
                        const pageCount = pdfDocument?.numPages || pdfPageCount;
                        if (navigating || !pageCount || pageNumber < 1 ||
                            pageNumber > pageCount || pageNumber === activePageNumber) return;
                        hasNavigatedComic = true;
                        navigating = true;
                        updatePageNavigation();
                        try {
                            await renderComicPage(pageNumber);
                        } catch (error) {
                            if (isCurrentOperation()) {
                                await showPageLoadFailure(error, pageRenderId);
                            }
                        } finally {
                            if (isCurrentOperation()) {
                                navigating = false;
                                updatePageNavigation();
                            }
                        }
                    }

                    previousButton.addEventListener('click', () => {
                        void navigateComicPage(-1);
                    });
                    nextButton.addEventListener('click', () => {
                        void navigateComicPage(1);
                    });
                    retryButton.addEventListener('click', () => {
                        void retryCurrentComicPage();
                    });
                    activeR2ComicPdfNavigate = navigateComicPage;
                    updatePageNavigation();
                    pageStatus.textContent = 'Loading comic...';
                    try {
                        const initialRenderId = pageRenderId;
                        const cached = await drawCachedPage(activePageNumber, initialRenderId);
                        if (!isCurrentOperation(initialRenderId)) return;
                        if (cached) {
                            renderedPageNumber = activePageNumber;
                            pageIndicator.textContent = `Page ${activePageNumber} (cached)`;
                        }
                        const loaded = await loadComicPdf(false, true, initialRenderId);
                        if (!isCurrentOperation(initialRenderId)) return;
                        if (!loaded) throw new Error('Could not load the comic PDF.');
                        if (activePageNumber > pdfDocument.numPages) {
                            activePageNumber = 1;
                            renderedPageNumber = null;
                            clearComicCanvas();
                            try {
                                localStorage.setItem(lastPageKey, '1');
                            } catch (error) {
                                console.warn('Could not reset the last-read comic page:', error);
                            }
                        }
                        updatePageNavigation(initialRenderId);
                        await renderComicPage(activePageNumber);
                        saveInitialReadingProgress(work, activePageNumber, pdfDocument.numPages);
                    } catch (error) {
                        if (isCurrentOperation()) {
                            await showPageLoadFailure(error, pageRenderId);
                        }
                    }
                    return;
                } catch (error) {
                    if (openSessionId !== r2ComicReaderSessionId) return;
                    console.error('Could not open R2 comic PDF:', error);
                    readerBody.innerHTML = `<p>${escapeHtml(error.message || 'Could not open this comic PDF.')}</p>`;
                    return;
                }
            }
            return alert('No comic pages found for this work.');
        }

        readerBody.innerHTML = '';
        readerBody.style.overflowY = 'auto';
        readerBody.style.maxHeight = '';
        readerBody.style.textAlign = 'center';
        currentComicPageCount = pages.length;
        const pageToolbar = document.createElement('div');
        pageToolbar.className = 'comic-page-toolbar';
        pageToolbar.appendChild(createComicZoomControls());
        const readerViewport = document.getElementById('noncomic-reader-viewport');
        const clipFrame = document.getElementById('noncomic-reader-clip-frame');
        if (!readerViewport || !clipFrame || clipFrame.parentNode !== readerViewport) {
            throw new Error('Comic reader toolbar target is missing from the reader shell.');
        }
        readerViewport.insertBefore(pageToolbar, clipFrame);
        pages.forEach(page => {
            const surface = document.createElement('div');
            surface.className = 'comic-page-surface';
            surface.dataset.comicPageNumber = String(page.page_number);
            const img = document.createElement('img');
            img.src = page.image_url;
            img.alt = `Comic page ${page.page_number}`;
            surface.appendChild(img);
            readerBody.appendChild(surface);
        });
        const resumePageIndex = pages.findIndex(page =>
            Number(page.page_number) === Number(resumeAtProgress?.page_number)
        );
        const initialComicPageIndex = startingFromBeginning || !resumeAtProgress
            ? 0
            : Math.max(0, resumePageIndex >= 0 ? resumePageIndex : 0);
        suppressReadingProgressUntil = Date.now() + 500;
        saveInitialReadingProgress(
            work,
            Number(pages[initialComicPageIndex]?.page_number) || 1,
            currentComicPageCount
        );
        requestAnimationFrame(() => {
            if (openSessionId !== r2ComicReaderSessionId) return;
            const target = readerBody.querySelectorAll('.comic-page-surface')[initialComicPageIndex];
            const bodyRect = readerBody.getBoundingClientRect();
            if (target) {
                readerBody.scrollLeft = Math.max(0,
                    target.getBoundingClientRect().left - bodyRect.left + readerBody.scrollLeft);
            }
            activeComicZoomSurface();
        });
        return;
    }



    const paywallBanner = document.getElementById('paywall-banner');
    readerBody.innerHTML = '<p>Loading content...</p>';
    if (paywallBanner) paywallBanner.classList.add('hidden');

    const { data: chapters, error } = await supabaseClient
        .from('chapters_view')
        .select('*')
        .eq('work_id', work.id)
        .order('chapter_number', { ascending: true });

    if (openSessionId !== r2ComicReaderSessionId) return;
    if (error || !chapters || chapters.length === 0) {
        document.getElementById('reader-chapter-title').textContent = 'No Chapters Found';
        readerBody.innerHTML = '<p>No content available yet for this title.</p>';
        return;
    }

    currentWorkChapters = chapters;
    currentChapterIndex = resumeAtProgress
        ? Math.max(0, Math.min(chapters.length - 1, Number(resumeAtProgress.chapter_index) || 0))
        : 0;
    renderCurrentChapter();
    const savedPage = resumeAtProgress ? Math.max(1, Number(resumeAtProgress.page_number) || 1) : 1;
    saveInitialReadingProgress(
        work,
        savedPage,
        Number(resumeAtProgress?.total_pages) || null
    );
    suppressReadingProgressUntil = Date.now() + 500;
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            if (openSessionId !== r2ComicReaderSessionId) return;
            if (currentReadingLayout === 'horizontal') {
                measureNonComicHorizontalLayout(0, savedPage - 1);
            } else {
                readerBody.scrollTop = Math.max(0, (savedPage - 1) * Math.max(1, readerBody.clientHeight));
            }
        });
    });
}

function getUnitLabel(workCategory, isPlural = false) {
    const isPoetry = workCategory && workCategory.toLowerCase() === 'poetry';
    if (isPlural) {
        return isPoetry ? 'Tracks' : 'Chapters';
    }
    return isPoetry ? 'Track' : 'Chapter';
}

function escapeReaderText(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderCurrentChapter() {
    const chapter = currentWorkChapters[currentChapterIndex];
    const readerBody = document.getElementById('reader-body');
    if (!readerBody) return;

    readerBody.style.scrollBehavior = 'auto';
    const paywallBanner = document.getElementById('paywallBanner');

    let workCategory = '';

    if (window.currentWork && window.currentWork.category) {
        workCategory = window.currentWork.category;
    } else if (chapter && (chapter.category || chapter.work_category)) {
        workCategory = chapter.category || chapter.work_category;
    }

    if (!workCategory) {
        const pageHeading = document.getElementById('reader-chapter-title')?.textContent || document.querySelector('h1')?.textContent || '';
        if (pageHeading.toLowerCase().includes('melancholia') || pageHeading.toLowerCase().includes('archer')) {
            workCategory = 'poetry';
        }
    }

    const unitLabel = getUnitLabel(workCategory);
    const pluralLabel = getUnitLabel(workCategory, true);

    if (chapter && chapter.work_id) {
        localStorage.setItem('lastReadWork', chapter.work_id);
        localStorage.setItem('lastReadChapterIndex', currentChapterIndex);
    }

    const chapterTitleEl = document.getElementById('reader-chapter-title');
    if (chapterTitleEl && chapter) {
        if (chapter.chapter_number === 0 || (chapter.title && chapter.title.toUpperCase() === 'PROLOGUE')) {
            chapterTitleEl.textContent = chapter.title || 'PROLOGUE';
        } else {
            const chapterName = chapter.title ? `: ${chapter.title}` : '';
            chapterTitleEl.textContent = `${unitLabel} ${chapter.chapter_number}${chapterName}`;
        }
    }

    const readerBookmarkBtn = document.getElementById('reader-bookmark-btn');
    if (readerBookmarkBtn && chapter) {
        readerBookmarkBtn.onclick = () => {
            const title = chapterTitleEl ? chapterTitleEl.textContent : 'GleanWord Story';
            toggleBookmark(
                chapter.work_id,
                title,
                workCategory || 'Story',
                currentChapterIndex,
                getCurrentReaderPageNumber()
            );
        };
    }

    const sectionElement = document.getElementById('reader-section-title');
    if (sectionElement) {
        sectionElement.textContent = chapter?.section_title || '';
    }

    if (chapter && chapter.content) {
        const rawContent = chapter.content;
        const isImportedDocument = Boolean(window.currentwork?.source_file_path);
        const readerContent = isImportedDocument
            ? `<div style="white-space: pre-wrap;">${escapeReaderText(rawContent)}</div>`
            : rawContent;

        let contentHTML = '';

        if (workCategory && workCategory.toLowerCase() === 'grammar') {
            contentHTML = `
        <div class="academic-reader-header" style="text-align: center; margin-bottom: 2rem; column-span: all;">
            <span class="badge-academic" style="background: #1e293b; color: #38bdf8; padding: 4px 12px; border-radius: 4px; font-size: 0.85rem;">Academic Analysis</span>
            <div class="topic-tag" style="margin-top: 10px; color: #38bdf8; font-weight: 500;">${chapter.title || ''}</div>
        </div>
        ${rawContent}
    `;
        } else {
            contentHTML = `
                <div class="chapter-marker chapter-start">${unitLabel} Begins</div>
                ${readerContent}
                <div class="chapter-marker chapter-end">${unitLabel} Ends</div>
            `;
        }

        if (currentChapterIndex === currentWorkChapters.length - 1) {
            const rawCompleted = window.currentwork ? window.currentwork.is_completed : false;
            const isBookFinished = rawCompleted === true || rawCompleted === 'true' || rawCompleted === 1;

            if (isBookFinished) {
                contentHTML += `
            <div class="chapter-end-card book-finished-card">
                <span class="end-icon">📚✨</span>
                <h3>The End</h3>
                <p>You have reached the final page of this work. Thank you for journeying through this book!</p>
                <div class="schedule-badge finished-badge" style="background: #28a745; color: #fff;">🎉 Complete Work</div>
            </div>
        `;
            } else {
                contentHTML += `
            <div class="chapter-end-card">
                <span class="end-icon">🎉</span>
                <h3>You're All Caught Up!</h3>
                <p>You've reached the end of the currently uploaded ${pluralLabel}.</p>
                <div class="schedule-badge">📅 New ${pluralLabel} drop Every Saturday!</div>
            </div>
        `;
            }
        }

        readerBody.innerHTML = contentHTML;

        if (workCategory && workCategory.toLowerCase() === 'grammar') {
            appendGlossingWorkshopToReader();
        }

    } else {
        if (paywallBanner) paywallBanner.classList.add('hidden');

        if (workCategory && workCategory.toLowerCase() === 'grammar') {
            readerBody.innerHTML = `
                <div class="research-paywall-card" style="background: linear-gradient(135deg, #0f172a 0%, #1e1b4b 100%); border: 1px solid #6366f1; border-radius: 12px; padding: 2.5rem 1.5rem; text-align: center; margin: 2rem 0;">
                    <div style="font-size: 2.5rem; margin-bottom: 0.5rem;">🔒</div>
                    <h3 style="font-size: 1.4rem; color: #fff; margin-bottom: 0.5rem;">Unlock Methodology & Sample Analysis</h3>
                    <p style="color: #cbd5e1; margin-bottom: 1.5rem; font-size: 0.95rem;">Subscribe to GleanWord for full access to step-by-step methodologies, syntactic derivation trees, and research models.</p>
                    <button id="reader-subscribe-btn" style="background: #22c55e; color: #fff; padding: 14px 28px; font-weight: bold; border-radius: 8px; border: none; cursor: pointer; font-size: 1rem;">
                        Subscribe for ₦1,000
                    </button>
                </div>
            `;
        } else {
            readerBody.innerHTML = `
                <div class="locked-chapter-banner" style="text-align: center; padding: 3rem 1rem;">
                    <p style="font-size: 1.25rem; font-weight: bold; margin-bottom: 0.5rem;">🔒 Unlock this ${unitLabel.toLowerCase()}</p>
                    <p style="margin-bottom: 1.5rem; color: #ccc;">Unlock this ${unitLabel.toLowerCase()} and all other works on GleanWord.</p>
                    <button id="reader-subscribe-btn" style="padding: 16px 36px; font-size: 1.15rem; font-weight: bold;">Subscribe for ₦1,000</button>
                </div>
            `;
        }
    }

    applyReaderPreferences();

    readerBody.scrollLeft = 0;
    readerBody.scrollTop = 0;
    requestAnimationFrame(() => {
        readerBody.style.scrollBehavior = '';
    });

    const prevBtn = document.getElementById('prev-chapter-btn');
    const nextBtn = document.getElementById('next-chapter-btn');
    if (prevBtn) prevBtn.style.display = currentChapterIndex > 0 ? 'inline-block' : 'none';
    if (nextBtn) nextBtn.style.display = currentChapterIndex < currentWorkChapters.length - 1 ? 'inline-block' : 'none';
    if (!currentReaderIsComic && currentReadingLayout === 'horizontal') {
        nonComicHorizontalPageIndex = 0;
        measureNonComicHorizontalLayout(0, 0);
    }

    if (chapter?.work_id) {
        const changedChapter = lastRenderedProgressWorkId === chapter.work_id &&
            lastRenderedProgressChapterIndex !== currentChapterIndex;
        lastRenderedProgressWorkId = chapter.work_id;
        lastRenderedProgressChapterIndex = currentChapterIndex;
        if (changedChapter) scheduleReadingProgressSave({ pageNumber: 1, totalPages: 1 });
    }
}

const LEIPZIG_TAGS = {
    "1SG": "First-Person Singular",
    "2SG": "Second-Person Singular",
    "3SG": "Third-Person Singular",
    "1PL": "First-Person Plural",
    "2PL": "Second-Person Plural",
    "3PL": "Third-Person Plural",
    "N": "Noun",
    "V": "Verb",
    "ADJ": "Adjective",
    "ADV": "Adverb",
    "DET": "Determiner",
    "DEM": "Demonstrative",
    "PRS": "Present Tense",
    "PST": "Past Tense",
    "FUT": "Future Tense",
    "PROG": "Progressive Aspect",
    "PRF": "Perfective Aspect",
    "HAB": "Habitual Aspect",
    "NEG": "Negative Marker",
    "FOC": "Focus Marker (e.g., 'ni')",
    "PL": "Plural Inflection",
    "RED": "Reduplication",
    "PASS": "Passive Voice",
    "CAUS": "Causative Affix",
    "COP": "Copula Verb (e.g., 'ni' / 'jẹ')",
    "DEF": "Definite Marker (e.g., 'náà')",
    "GEN": "Genitive / Associative Marker (e.g., 'ti')"
};

function renderGlossInputs(tokens) {
    const container = document.getElementById('glossing-tokens-container');
    if (!container) return;
    container.innerHTML = '';

    let datalist = document.getElementById('leipzig-datalist');
    if (!datalist) {
        datalist = document.createElement('datalist');
        datalist.id = 'leipzig-datalist';
        document.body.appendChild(datalist);
    }

    datalist.innerHTML = Object.entries(LEIPZIG_TAGS).map(([key, desc]) =>
        `<option value="${key}">${key}: ${desc}</option>`
    ).join('');

    tokens.forEach((token, index) => {
        const tokenDiv = document.createElement('div');
        tokenDiv.className = 'gloss-token';

        tokenDiv.innerHTML = `
            <!-- Tier 1: Source Word -->
            <span class="source-word">${escapeHtml(token)}</span>
            
            <!-- Tier 2: Hybrid Input (Custom Lexical Text OR Leipzig Tag) -->
            <input 
                type="text" 
                class="gloss-input" 
                list="leipzig-datalist" 
                placeholder="e.g., buy or FOC"
                data-index="${index}"
            />
        `;

        container.appendChild(tokenDiv);
    });
}

function getFormattedGloss(inputValue) {
    const trimmed = inputValue.trim();
    if (!trimmed) return '***';

    const upper = trimmed.toUpperCase();

    const isGrammaticalTag = Object.keys(LEIPZIG_TAGS).some(tag => tag.toUpperCase() === upper);

    return isGrammaticalTag ? upper : trimmed.toLowerCase();
}

function appendGlossingWorkshopToReader() {
    const readerBody = document.getElementById('reader-body');
    if (!readerBody) return;

    const existing = readerBody.querySelector('.glossing-workshop-container');
    if (existing) existing.remove();

    const workshopDiv = document.createElement('div');
    workshopDiv.className = 'glossing-workshop-container';
    workshopDiv.style.cssText = 'background: #0f172a; border: 1px solid #334155; border-radius: 12px; padding: 2rem; margin-top: 3rem; color: #f8fafc;';

    workshopDiv.innerHTML = `
        <h3 style="color: #38bdf8; margin-bottom: 0.5rem; font-size: 1.2rem;">🔬 Interactive Leipzig Glossing Workshop</h3>
        <p style="color: #94a3b8; font-size: 0.9rem; margin-bottom: 1.5rem;">Practice breaking down your source text into standard interlinear glossed tiers for your project chapter.</p>
        
        <div style="margin-bottom: 1rem;">
            <label style="display: block; font-size: 0.85rem; font-weight: bold; margin-bottom: 0.5rem; color: #cbd5e1;">Source Language Sentence</label>
            <input type="text" id="workshopSourceInput" placeholder="e.g., Ọmọ náà ni-ó ra aṣọ" style="width: 100%; padding: 10px; background: #1e293b; border: 1px solid #475569; color: #fff; border-radius: 6px;" />
        </div>

        <button id="workshopGenerateBtn" style="background: #38bdf8; color: #0f172a; font-weight: bold; padding: 10px 20px; border: none; border-radius: 6px; cursor: pointer; margin-bottom: 1.5rem;">
            Generate Morpheme Breakdown
        </button>

        <div id="workshopOutputArea" style="display: none;">
            <div style="background: #1e293b; padding: 1.25rem; border-radius: 8px; border: 1px solid #475569;">
                <p style="font-size: 0.8rem; color: #38bdf8; font-weight: bold; margin-bottom: 0.5rem;">TIER 2 & 3 ALIGNMENT:</p>
                <div id="workshopBlocksGrid" style="display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 1rem;"></div>
                
                <div>
                    <label style="display: block; font-size: 0.85rem; font-weight: bold; margin-bottom: 0.5rem; color: #cbd5e1;">Free English Translation</label>
                    <input type="text" id="workshopTranslationInput" placeholder="e.g., It is the child that bought clothes." style="width: 100%; padding: 8px; background: #0f172a; border: 1px solid #475569; color: #fff; border-radius: 6px;" />
                </div>
            </div>

            <button id="workshopExportBtn" style="background: #22c55e; color: #fff; font-weight: bold; padding: 10px 20px; border: none; border-radius: 6px; cursor: pointer; margin-top: 1rem;">
                Copy Formatted Text for Manuscript
            </button>
        </div>
    `;

    readerBody.appendChild(workshopDiv);

    document.getElementById('workshopGenerateBtn').addEventListener('click', () => {
        const sentence = document.getElementById('workshopSourceInput').value.trim();
        if (!sentence) return;

        const words = sentence.split(/\s+/);
        const grid = document.getElementById('workshopBlocksGrid');
        grid.innerHTML = '';

        let datalist = document.getElementById('leipzig-datalist');
        if (!datalist) {
            datalist = document.createElement('datalist');
            datalist.id = 'leipzig-datalist';
            document.body.appendChild(datalist);
        }

        datalist.innerHTML = Object.entries(LEIPZIG_TAGS).map(([tag, desc]) =>
            `<option value="${tag}">${tag}: ${desc}</option>`
        ).join('');

        words.forEach((word, index) => {
            grid.innerHTML += `
                <div style="background: var(--surface-color, #0f172a); padding: 8px; border-radius: 6px;">
                    <div style="font-size: 0.9rem; font-weight: bold; margin-bottom: 4px;">${word}</div>
                    <input 
                        type="text" 
                        class="leipzig-input" 
                        list="leipzig-datalist" 
                        placeholder="e.g., buy or FOC" 
                        style="width: 100%; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-primary); color: var(--text-primary); box-sizing: border-box;"
                        data-index="${index}"
                    />
                </div>
            `;
        });
        document.getElementById('workshopOutputArea').style.display = 'block';
    });

    const exportBtn = document.getElementById('workshopExportBtn');
    if (exportBtn) {
        exportBtn.addEventListener('click', () => {
            const sourceSentence = document.getElementById('workshopSourceInput').value.trim();
            const translation = document.getElementById('workshopTranslationInput').value.trim();

            const inputs = document.querySelectorAll('.leipzig-input');
            const gridBlocks = document.querySelectorAll('#workshopBlocksGrid > div');

            if (!sourceSentence) return;

            let tier1Words = [];
            let tier2Glosses = [];

            gridBlocks.forEach((block, index) => {
                const word = block.querySelector('div').textContent;
                const input = inputs[index];
                const rawValue = input ? input.value.trim() : '';

                let formattedVal = '---';
                if (rawValue) {
                    const upper = rawValue.toUpperCase();
                    const isTag = Object.keys(LEIPZIG_TAGS).some(tag => tag.toUpperCase() === upper);
                    formattedVal = isTag ? upper : rawValue.toLowerCase();
                }

                tier1Words.push(word);
                tier2Glosses.push(formattedVal);
            });

            const formattedOutput =
                `${tier1Words.join('\t')}
${tier2Glosses.join('\t')}
'${translation || 'No translation provided'}'`;

            navigator.clipboard.writeText(formattedOutput).then(() => {
                const originalText = exportBtn.textContent;

                exportBtn.textContent = '✓ Copied to Clipboard!';
                exportBtn.style.background = '#16a34a';

                setTimeout(() => {
                    exportBtn.textContent = originalText;
                    exportBtn.style.background = '#22c55e';
                }, 2000);
            }).catch(err => {
                console.error('Failed to copy text: ', err);
                alert('Could not copy to clipboard automatically.');
            });
        });
    }
}

document.getElementById('next-chapter-btn')?.addEventListener('click', () => {
    if (typeof currentChapterIndex !== 'undefined' && currentChapterIndex < currentWorkChapters.length - 1) {
        currentChapterIndex++;
        renderCurrentChapter();
    }
});

function goToPreviousChapter() {
    const readerBody = document.getElementById('reader-body');
    if (!readerBody) return;

    if (typeof currentChapterIndex !== 'undefined' && currentChapterIndex > 0) {
        currentChapterIndex--;

        readerBody.style.scrollBehavior = 'auto';
        renderCurrentChapter();

        readerBody.scrollLeft = readerBody.scrollWidth;

        requestAnimationFrame(() => {
            readerBody.style.scrollBehavior = '';
        });
    }
}

document.getElementById('prev-chapter-btn')?.addEventListener('click', () => {
    goToPreviousChapter();
});

function renderGrammarSubfieldFilters() {
    let filterContainer = document.getElementById('subfieldFilterContainer');
    if (!filterContainer) {
        filterContainer = document.createElement('div');
        filterContainer.id = 'subfieldFilterContainer';
        filterContainer.style.cssText = 'display: flex; gap: 8px; flex-wrap: wrap; margin: 1.5rem auto; justify-content: center; max-width: 900px;';

        const catalogHeader = document.querySelector('#catalog-view p') || document.querySelector('#catalog-view h1');
        if (catalogHeader && catalogHeader.parentNode) {
            catalogHeader.parentNode.insertBefore(filterContainer, catalogHeader.nextSibling);
        } else {
            const booksGrid = document.getElementById('books-grid');
            if (booksGrid && booksGrid.parentNode) {
                booksGrid.parentNode.insertBefore(filterContainer, booksGrid);
            }
        }
    }

    const subfields = [
        "All Grammar",
        "Syntax & Morphology",
        "Formal Semantics & Pragmatics",
        "Digital Sociolinguistics & CMC",
        "Phonology & Phonetics"
    ];

    filterContainer.innerHTML = '';
    subfields.forEach((sub, index) => {
        const btn = document.createElement('button');
        btn.textContent = sub;

        const isActive = index === 0;
        btn.style.cssText = `background: ${isActive ? '#38bdf8' : '#1e293b'}; color: ${isActive ? '#0f172a' : '#cbd5e1'}; border: 1px solid ${isActive ? '#38bdf8' : '#334155'}; padding: 6px 14px; border-radius: 20px; font-size: 0.8rem; cursor: pointer; font-weight: 600; transition: all 0.2s;`;

        btn.addEventListener('click', () => {
            filterContainer.querySelectorAll('button').forEach(b => {
                b.style.background = '#1e293b';
                b.style.color = '#cbd5e1';
                b.style.borderColor = '#334155';
            });
            btn.style.background = '#38bdf8';
            btn.style.color = '#0f172a';
            btn.style.borderColor = '#38bdf8';

            filterWorksBySubfield(sub);
        });

        filterContainer.appendChild(btn);
    });
    filterContainer.style.display = 'flex';
}

function filterWorksBySubfield(subfield) {
    const cards = document.querySelectorAll('.book-card');
    cards.forEach(card => {
        const cardSubfield = card.getAttribute('data-subfield');
        if (subfield === 'All Grammar' || cardSubfield === subfield) {
            card.style.display = 'flex';
        } else {
            card.style.display = 'none';
        }
    });
}

function hideGrammarSubfieldFilters() {
    const filterContainer = document.getElementById('subfieldFilterContainer');
    if (filterContainer) {
        filterContainer.style.display = 'none';
    }
}

categoryBtns.forEach((btn) => {
    btn.addEventListener('click', (e) => {
        categoryBtns.forEach((b) => b.classList.remove('active'));
        e.target.classList.add('active');
        activeCategory = e.target.dataset.category;

        if (activeCategory && activeCategory.toLowerCase() === 'grammar') {
            renderGrammarSubfieldFilters();
        } else {
            hideGrammarSubfieldFilters();
        }

        fetchWorks(activeCategory);
    });
});

function showCatalog() {
    void flushReadingProgress();
    invalidateR2ComicReaderSession();
    exitReaderFullScreen();
    clearNonComicPageFlip();
    resetComicZoom();
    currentReaderIsComic = false;
    currentComicPageCount = 0;
    readerView.classList.add('hidden');
    catalogView.classList.remove('hidden');
    document.querySelector('header')?.classList.remove('hidden');
    window.scrollTo(0, 0);
    void refreshResumeReadingButton();
}

backToCatalogBtn.addEventListener('click', showCatalog);
navHome.addEventListener('click', showCatalog);


const readerThemeToggleBtn = document.getElementById('reader-theme-toggle');

function syncThemeToggleButtons() {
    const isDarkMode = document.body.classList.contains('dark-mode');
    if (themeToggleBtn) {
        themeToggleBtn.innerHTML = isDarkMode ? '&#9728;' : '&#9790;';
    }
    if (readerThemeToggleBtn) {
        const icon = readerThemeToggleBtn.querySelector('.reader-theme-icon');
        const label = readerThemeToggleBtn.querySelector('.reader-theme-label');
        if (icon) icon.textContent = isDarkMode ? '☀' : '☾';
        if (label) label.textContent = isDarkMode ? 'Light' : 'Dark';
        readerThemeToggleBtn.setAttribute('aria-label', isDarkMode ? 'Switch to light mode' : 'Switch to dark mode');
        readerThemeToggleBtn.title = isDarkMode ? 'Switch to light mode' : 'Switch to dark mode';
    }
    const fullscreenThemeButton = document.getElementById('fullscreen-theme-toggle');
    if (fullscreenThemeButton) {
        fullscreenThemeButton.textContent = isDarkMode ? 'Light' : 'Dark';
        fullscreenThemeButton.setAttribute('aria-label', isDarkMode ? 'Switch to light mode' : 'Switch to dark mode');
    }
}

function setDarkMode(isDarkMode) {
    document.body.classList.toggle('dark-mode', isDarkMode);
    localStorage.setItem('theme', isDarkMode ? 'dark' : 'light');
    syncThemeToggleButtons();
}

document.body.classList.toggle('dark-mode', localStorage.getItem('theme') === 'dark');
syncThemeToggleButtons();

themeToggleBtn?.addEventListener('click', () => {
    setDarkMode(!document.body.classList.contains('dark-mode'));
});

readerThemeToggleBtn?.addEventListener('click', () => {
    setDarkMode(!document.body.classList.contains('dark-mode'));
});

const drawerThemeBtn = document.getElementById('drawer-theme-toggle');
if (drawerThemeBtn) {
    drawerThemeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        themeToggleBtn.click();
        if (typeof closeDrawer === 'function') closeDrawer();
    });
}

function changeReaderFontSize(amount) {
    currentFontSize = Math.max(8, Math.min(28, currentFontSize + amount));
    localStorage.setItem('gleanword_font_size', String(currentFontSize));
    updateFontSize();
}

function updateFontSize() {
    document.documentElement.style.setProperty('--font-size-reader', `${currentFontSize}px`);
    applyReaderPreferences();
    requestAnimationFrame(reflowNonComicReader);
}

fetchWorks('all');
hideGrammarSubfieldFilters();
void refreshResumeReadingButton();

function turnNonComicHorizontalPage(direction) {
    if (currentReaderIsComic || currentReadingLayout !== 'horizontal') return;
    const body = document.getElementById('reader-body');
    if (!body || body.clientWidth <= 0 || nonComicHorizontalPageCount < 1) return;

    if (horizontalPageTurnLocked) {
        clearTimeout(horizontalPageTurnTimer);
        horizontalPageTurnTimer = null;
        const activeOverlay = document.getElementById('reader-page-flip-overlay');
        if (activeOverlay) {
            activeOverlay.classList.remove('flip-forward', 'flip-backward');
            activeOverlay.hidden = true;
        }
        body.style.transition = 'none';
        void body.offsetWidth;
        body.style.transition = '';
        horizontalPageTurnLocked = false;
    }

    const targetPage = nonComicHorizontalPageIndex + direction;
    if (targetPage < 0 && currentChapterIndex <= 0) return;
    if (targetPage >= nonComicHorizontalPageCount && direction > 0 &&
        currentChapterIndex >= currentWorkChapters.length - 1) return;

    horizontalPageTurnLocked = true;
    const flipOverlay = document.getElementById('reader-page-flip-overlay');
    if (flipOverlay) {
        flipOverlay.hidden = false;
        flipOverlay.classList.remove('flip-forward', 'flip-backward');
        void flipOverlay.offsetWidth;
        flipOverlay.classList.add(direction > 0 ? 'flip-forward' : 'flip-backward');
    }

    if (targetPage >= nonComicHorizontalPageCount) {
        document.getElementById('next-chapter-btn')?.click();
    } else if (targetPage < 0) {
        currentChapterIndex--;
        renderCurrentChapter();
    } else {
        setNonComicHorizontalPage(targetPage, true);
        scheduleReadingProgressSave({
            pageNumber: targetPage + 1,
            totalPages: nonComicHorizontalPageCount
        });
    }

    horizontalPageTurnTimer = setTimeout(() => {
        if (flipOverlay) {
            flipOverlay.classList.remove('flip-forward', 'flip-backward');
            flipOverlay.hidden = true;
        }
        horizontalPageTurnTimer = null;
        horizontalPageTurnLocked = false;
    }, 280);
}

document.getElementById('page-right-btn')?.addEventListener('click', () => {
    if (activeR2ComicPdfNavigate) {
        void activeR2ComicPdfNavigate(1);
        return;
    }
    const readerBody = document.getElementById('reader-body');
    if (!readerBody) return;

    if (currentReaderIsComic) {
        if (comicZoomScale > 1) resetComicZoom();
        const maxScroll = readerBody.scrollWidth - readerBody.clientWidth;
        if (readerBody.scrollLeft >= maxScroll - 30) return;
        readerBody.scrollBy({ left: readerBody.clientWidth + 20, behavior: 'smooth' });
    } else if (currentReadingLayout === 'horizontal') {
        turnNonComicHorizontalPage(1);
    } else {
        const maxScroll = readerBody.scrollHeight - readerBody.clientHeight;
        if (readerBody.scrollTop >= maxScroll - 30) {
            document.getElementById('next-chapter-btn')?.click();
        } else {
            readerBody.scrollBy({ top: readerBody.clientHeight * 0.9, behavior: 'smooth' });
        }
    }
});

document.getElementById('page-left-btn')?.addEventListener('click', () => {
    if (activeR2ComicPdfNavigate) {
        void activeR2ComicPdfNavigate(-1);
        return;
    }
    const readerBody = document.getElementById('reader-body');
    if (!readerBody) return;

    if (currentReaderIsComic) {
        if (comicZoomScale > 1) resetComicZoom();
        if (readerBody.scrollLeft > 30) {
            readerBody.scrollBy({ left: -(readerBody.clientWidth + 20), behavior: 'smooth' });
        }
        return;
    } else if (currentReadingLayout === 'horizontal') {
        turnNonComicHorizontalPage(-1);
    } else if (readerBody.scrollTop <= 30) {
        if (typeof currentChapterIndex !== 'undefined' && currentChapterIndex > 0) {
            currentChapterIndex--;
            renderCurrentChapter();
        }
    } else {
        readerBody.scrollBy({ top: -(readerBody.clientHeight * 0.9), behavior: 'smooth' });
    }
});

document.addEventListener('keydown', event => {
    if (readerView.classList.contains('hidden') || event.altKey || event.ctrlKey || event.metaKey ||
        event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        document.getElementById(event.key === 'ArrowRight' ? 'page-right-btn' : 'page-left-btn')?.click();
    }
});

let touchStartX = 0;
let touchStartY = 0;
let touchEndX = 0;
let touchEndY = 0;
let touchStartIgnored = false;

const readerContainer = document.getElementById('reader-body');
const readerViewport = document.getElementById('noncomic-reader-viewport');

readerViewport?.addEventListener('wheel', event => {
    if (currentReaderIsComic || currentReadingLayout !== 'horizontal' ||
        !readerView.classList.contains('non-comic-horizontal-mode') ||
        readerView.classList.contains('hidden')) return;

    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], .modal-overlay, .gleanword-modal-overlay')) return;
    let ancestor = target;
    while (ancestor && ancestor !== readerViewport) {
        const style = getComputedStyle(ancestor);
        const scrollsHorizontally = /(auto|scroll)/.test(style.overflowX) &&
            ancestor.scrollWidth > ancestor.clientWidth;
        const scrollsVertically = /(auto|scroll)/.test(style.overflowY) &&
            ancestor.scrollHeight > ancestor.clientHeight;
        if (scrollsHorizontally || scrollsVertically) return;
        ancestor = ancestor.parentElement;
    }

    handleDiscreteHorizontalWheel(event, turnNonComicHorizontalPage);
}, { passive: false });

function turnComicPageByWheel(direction) {
    if (activeR2ComicPdfNavigate) {
        void activeR2ComicPdfNavigate(direction);
        return;
    }
    const body = document.getElementById('reader-body');
    if (!body) return;
    const maxScroll = body.scrollWidth - body.clientWidth;
    if (direction > 0 && body.scrollLeft >= maxScroll - 30) return;
    if (direction < 0 && body.scrollLeft <= 30) return;
    resetComicZoom();
    body.scrollBy({
        left: direction * (body.clientWidth + 20),
        behavior: 'smooth'
    });
}

readerContainer?.addEventListener('wheel', event => {
    if (!currentReaderIsComic || comicZoomScale > 1 ||
        readerView.classList.contains('hidden')) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('button, input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
    handleDiscreteHorizontalWheel(event, turnComicPageByWheel);
}, { passive: false });

if (readerContainer) {
    readerContainer.addEventListener('touchstart', (e) => {
        const touch = e.changedTouches[0];
        if (!touch) return;
        touchStartIgnored = !currentReaderIsComic && currentReadingLayout === 'horizontal' &&
            Boolean(e.target.closest('button, a, input, select, textarea, [contenteditable="true"]'));
        touchStartX = touch.screenX;
        touchStartY = touch.screenY;
    }, { passive: true });

    readerContainer.addEventListener('touchend', (e) => {
        const touch = e.changedTouches[0];
        if (!touch) return;
        if (!currentReaderIsComic && currentReadingLayout === 'horizontal') return;
        touchEndX = touch.screenX;
        touchEndY = touch.screenY;
        if (touchStartIgnored) {
            touchStartIgnored = false;
            return;
        }
        handleSwipeGesture();
    }, { passive: true });
}

readerViewport?.addEventListener('touchstart', event => {
    if (currentReaderIsComic || currentReadingLayout !== 'horizontal') return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    touchStartIgnored = event.touches.length !== 1 ||
        Boolean(event.target.closest('button, a, input, select, textarea, [contenteditable="true"]'));
    touchStartX = touch.screenX;
    touchStartY = touch.screenY;
}, { passive: true });

readerViewport?.addEventListener('touchend', event => {
    if (currentReaderIsComic || currentReadingLayout !== 'horizontal') return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    touchEndX = touch.screenX;
    touchEndY = touch.screenY;
    if (touchStartIgnored) {
        touchStartIgnored = false;
        return;
    }
    handleSwipeGesture();
}, { passive: true });

readerViewport?.addEventListener('click', event => {
    if (currentReaderIsComic || currentReadingLayout !== 'horizontal' ||
        event.target.closest('button, a, input, select, textarea, [contenteditable="true"]') ||
        window.getSelection()?.toString()) return;
    const bounds = readerViewport.getBoundingClientRect();
    const relativeX = event.clientX - bounds.left;
    if (relativeX <= bounds.width * 0.16) turnNonComicHorizontalPage(-1);
    else if (relativeX >= bounds.width * 0.84) turnNonComicHorizontalPage(1);
});

function handleSwipeGesture() {
    if (comicZoomGestureOccurred) return;
    if (currentReaderIsComic && comicZoomScale > 1) return;
    const swipeDistanceX = touchEndX - touchStartX;
    const readerBody = document.getElementById('reader-body');
    if (!readerBody) return;

    if (!currentReaderIsComic && currentReadingLayout === 'horizontal') {
        const swipeDistanceY = touchEndY - touchStartY;
        const viewportWidth = readerViewport?.clientWidth || window.innerWidth;
        const threshold = Math.max(40, viewportWidth * 0.15);
        if (Math.abs(swipeDistanceX) < threshold ||
            Math.abs(swipeDistanceX) <= Math.abs(swipeDistanceY) * 1.2) return;
        turnNonComicHorizontalPage(swipeDistanceX < 0 ? 1 : -1);
        return;
    }

    if (Math.abs(swipeDistanceX) > 40) {
        if (activeR2ComicPdfNavigate) {
            void activeR2ComicPdfNavigate(swipeDistanceX < 0 ? 1 : -1);
            return;
        }
        if (currentReaderIsComic) {
            const maxScroll = readerBody.scrollWidth - readerBody.clientWidth;
            const currentScroll = readerBody.scrollLeft;
            resetComicZoom();
            if (swipeDistanceX < 0) {
                if (currentScroll < maxScroll - 30) {
                    readerBody.scrollBy({ left: readerBody.clientWidth + 20, behavior: 'smooth' });
                }
            } else {
                readerBody.scrollBy({ left: -(readerBody.clientWidth + 20), behavior: 'smooth' });
            }
            return;
        }
        if (currentReadingLayout === 'horizontal') {
            turnNonComicHorizontalPage(swipeDistanceX < 0 ? 1 : -1);
            return;
        }
        const maxScroll = readerBody.scrollHeight - readerBody.clientHeight;
        const currentScroll = readerBody.scrollTop;
        if (swipeDistanceX < 0) {
            if (currentScroll >= maxScroll - 30) {
                document.getElementById('next-chapter-btn')?.click();
            } else {
                readerBody.scrollBy({ top: readerBody.clientHeight * 0.9, behavior: 'smooth' });
            }
        } else if (swipeDistanceX > 0) {
            if (currentScroll <= 30) {
                if (typeof currentChapterIndex !== 'undefined' && currentChapterIndex > 0) {
                    currentChapterIndex--;
                    renderCurrentChapter();
                }
            } else {
                readerBody.scrollBy({ top: -(readerBody.clientHeight * 0.9), behavior: 'smooth' });
            }
        }
    }
}

const categorySelect = document.getElementById('modal-corpus-category');
const textContentContainer = document.getElementById('text-content-container');
const comicUploadBox = document.getElementById('comicUploadContainer');
const textContentInput = document.getElementById('modal-corpus-content');
const documentImportInput = document.getElementById('documentImportFileInput');
const largeUploadWarning = document.getElementById('large-upload-warning');
const largeUploadAcknowledgment = document.getElementById('large-upload-acknowledgment');
const LARGE_BOOK_UPLOAD_THRESHOLD_BYTES = 45 * 1024 * 1024;
const MAX_BOOK_UPLOAD_BYTES = 150 * 1024 * 1024;
const documentUploadProgress = document.getElementById('document-upload-progress');
const documentUploadProgressText = document.getElementById('document-upload-progress-text');
const largeUploadConfirmationModal = document.getElementById('large-upload-confirmation-modal');
const largeUploadCancelButton = document.getElementById('large-upload-cancel-btn');
const largeUploadConfirmButton = document.getElementById('large-upload-confirm-btn');
let resolveLargeUploadConfirmation = null;
let largeUploadConfirmationPromise = null;

function finishLargeUploadConfirmation(confirmed) {
    if (!resolveLargeUploadConfirmation) return;
    const resolve = resolveLargeUploadConfirmation;
    resolveLargeUploadConfirmation = null;
    largeUploadConfirmationPromise = null;
    if (largeUploadConfirmationModal) {
        largeUploadConfirmationModal.style.display = 'none';
        largeUploadConfirmationModal.setAttribute('aria-hidden', 'true');
    }
    resolve(confirmed);
}

function confirmLargeUpload() {
    if (largeUploadConfirmationPromise) return largeUploadConfirmationPromise;
    if (!largeUploadConfirmationModal || !largeUploadCancelButton || !largeUploadConfirmButton) {
        return Promise.resolve(false);
    }
    largeUploadConfirmationModal.removeAttribute('aria-hidden');
    largeUploadConfirmationModal.style.display = 'flex';
    largeUploadConfirmationPromise = new Promise(resolve => {
        resolveLargeUploadConfirmation = resolve;
    });
    largeUploadConfirmButton.focus();
    return largeUploadConfirmationPromise;
}

largeUploadCancelButton?.addEventListener('click', () => finishLargeUploadConfirmation(false));
largeUploadConfirmButton?.addEventListener('click', () => finishLargeUploadConfirmation(true));
largeUploadConfirmationModal?.addEventListener('click', event => {
    if (event.target === largeUploadConfirmationModal) finishLargeUploadConfirmation(false);
});
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && largeUploadConfirmationPromise) {
        finishLargeUploadConfirmation(false);
    }
});

function updateLargeUploadWarning() {
    if (!largeUploadWarning) return;
    const file = documentImportInput?.files?.[0];
    const isLargeUpload = Boolean(file && file.size > LARGE_BOOK_UPLOAD_THRESHOLD_BYTES);
    largeUploadWarning.hidden = !isLargeUpload;
    if (largeUploadAcknowledgment) {
        largeUploadAcknowledgment.required = isLargeUpload;
        if (!isLargeUpload) largeUploadAcknowledgment.checked = false;
    }
}

function setDocumentUploadProgress(loaded, total, visible = true) {
    if (!documentUploadProgress || !documentUploadProgressText) return;
    documentUploadProgress.style.display = visible ? 'block' : 'none';
    documentUploadProgressText.style.display = visible ? 'block' : 'none';
    if (!visible) return;
    const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
    documentUploadProgress.value = percent;
    documentUploadProgressText.textContent = total > 0
        ? `Uploading to secure storage: ${percent}%`
        : 'Uploading to secure storage...';
}

function uploadBookToR2(uploadUrl, contentType, file) {
    return new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open('PUT', uploadUrl);
        request.setRequestHeader('Content-Type', contentType);
        request.upload.addEventListener('progress', event => {
            setDocumentUploadProgress(event.loaded, event.lengthComputable ? event.total : file.size);
        });
        request.addEventListener('load', () => {
            if (request.status >= 200 && request.status < 300) {
                resolve();
            } else {
                reject(new Error(`R2 upload failed (HTTP ${request.status} ${request.statusText}).`));
            }
        });
        request.addEventListener('error', () => reject(new Error('Could not connect to R2 to upload the source file.')));
        request.addEventListener('abort', () => reject(new Error('The R2 source file upload was cancelled.')));
        setDocumentUploadProgress(0, file.size);
        request.send(file);
    });
}

function toggleCorpusInputFields() {
    const category = categorySelect.value;
    const isComic = category === 'comic';
    const canImportDocument = WORK_CATEGORY_VALUES.includes(category);
    const hasImportedDocument = Boolean(documentImportInput?.files?.length);

    if (isComic) {
        textContentContainer.style.display = 'none';
        comicUploadBox.style.display = 'block';
    } else {
        textContentContainer.style.display = 'block';
        comicUploadBox.style.display = 'none';
    }

    if (textContentInput) textContentInput.required = !isComic && !hasImportedDocument;
    const documentImportContainer = document.getElementById('document-import-container');
    if (documentImportContainer) documentImportContainer.style.display = canImportDocument ? 'block' : 'none';
    if (documentImportInput) {
        documentImportInput.accept = isComic
            ? '.pdf,application/pdf'
            : '.pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    }
}

categorySelect.addEventListener('change', toggleCorpusInputFields);
documentImportInput?.addEventListener('change', () => {
    const file = documentImportInput.files?.[0];
    if (largeUploadAcknowledgment) largeUploadAcknowledgment.checked = false;
    if (file && file.size > MAX_BOOK_UPLOAD_BYTES) {
        alert('The selected document exceeds the 150 MiB limit.');
        documentImportInput.value = '';
    }
    updateLargeUploadWarning();
    toggleCorpusInputFields();
});
toggleCorpusInputFields();

let comicPages = [];
let currentPageIndex = 0;

function loadComicViewer(pagesArray) {
    comicPages = pagesArray;
    currentPageIndex = 0;
    renderPage();
    document.getElementById('comicViewerModal').style.display = 'flex';
}

function renderPage() {
    if (comicPages.length === 0) return;
    const imgElement = document.getElementById('comicPageImage');
    const indicator = document.getElementById('comicPageIndicator');

    imgElement.src = comicPages[currentPageIndex];
    indicator.textContent = `Page ${currentPageIndex + 1} of ${comicPages.length}`;

    // Preload next image for zero delay
    if (currentPageIndex + 1 < comicPages.length) {
        const nextImg = new Image();
        nextImg.src = comicPages[currentPageIndex + 1];
    }
}

document.getElementById('nextPageBtn').addEventListener('click', () => {
    if (currentPageIndex < comicPages.length - 1) {
        currentPageIndex++;
        renderPage();
    }
});

document.getElementById('prevPageBtn').addEventListener('click', () => {
    if (currentPageIndex > 0) {
        currentPageIndex--;
        renderPage();
    }
});

document.getElementById('closeComicViewer').addEventListener('click', () => {
    document.getElementById('comicViewerModal').style.display = 'none';
});

const PENDING_CHECKOUT_ACTION_KEY = 'pending_checkout_action';
const CHECKOUT_SUBSCRIPTION_PLAN_ID = 'premium-monthly';
const checkoutOtpModal = document.getElementById('checkoutOtpModal');
const checkoutOtpEmail = document.getElementById('checkoutOtpEmail');
const checkoutOtpCode = document.getElementById('checkoutOtpCode');
const checkoutOtpCodeSection = document.getElementById('checkoutOtpCodeSection');
const checkoutOtpError = document.getElementById('checkoutOtpError');
const sendCheckoutOtpButton = document.getElementById('sendCheckoutOtpBtn');
const resendCheckoutOtpButton = document.getElementById('resendCheckoutOtpBtn');
const verifyCheckoutOtpButton = document.getElementById('verifyCheckoutOtpBtn');
const checkoutTransitionOverlay = document.getElementById('checkout-transition-overlay');
const checkoutTransitionMessage = document.getElementById('checkout-transition-message');
const checkoutTransitionLongWait = document.getElementById('checkout-transition-long-wait');
let pendingCheckoutAction = null;
let checkoutOtpEmailValue = '';
let isInitializingCheckout = false;
let checkoutOtpCooldownInterval = null;
let checkoutTransitionTimer = null;
const checkoutButtonStates = new Map();

function setCheckoutButtonsDisabled(disabled) {
    const buttons = document.querySelectorAll(
        '.btn-buy, .subscribe-btn, #subscribe-btn, #sidebar-subscribe-btn, #reader-subscribe-btn, #modal-pay-btn, #paystackTriggerBtn'
    );
    if (disabled) {
        buttons.forEach(button => {
            if (!checkoutButtonStates.has(button)) checkoutButtonStates.set(button, button.disabled);
            button.disabled = true;
        });
        return;
    }
    for (const [button, wasDisabled] of checkoutButtonStates) {
        if (button.isConnected) button.disabled = wasDisabled;
    }
    checkoutButtonStates.clear();
}

function showCheckoutTransition(message) {
    if (!checkoutTransitionOverlay) return;
    checkoutTransitionMessage.textContent = message;
    checkoutTransitionLongWait.classList.remove('visible');
    checkoutTransitionOverlay.hidden = false;
    checkoutTransitionOverlay.style.display = 'flex';
    if (checkoutTransitionTimer) clearTimeout(checkoutTransitionTimer);
    checkoutTransitionTimer = setTimeout(() => {
        checkoutTransitionLongWait.classList.add('visible');
    }, 5000);
}

function updateCheckoutTransition(message) {
    if (checkoutTransitionMessage) checkoutTransitionMessage.textContent = message;
}

function hideCheckoutTransition() {
    if (!checkoutTransitionOverlay) return;
    checkoutTransitionOverlay.style.display = 'none';
    checkoutTransitionOverlay.hidden = true;
    checkoutTransitionLongWait?.classList.remove('visible');
    if (checkoutTransitionTimer) {
        clearTimeout(checkoutTransitionTimer);
        checkoutTransitionTimer = null;
    }
}

function releaseCheckoutLock() {
    isInitializingCheckout = false;
    setCheckoutButtonsDisabled(false);
    hideCheckoutTransition();
}

function warmCheckoutBackend() {
    const backendOrigin = BACKEND_API_BASE_URL.replace(/\/api\/?$/, '');
    void fetch(`${backendOrigin}/health`, { method: 'GET', cache: 'no-store' }).catch(() => {});
}

function setCheckoutOtpError(message = '') {
    if (checkoutOtpError) checkoutOtpError.textContent = message;
}

function setPendingCheckoutAction(action) {
    pendingCheckoutAction = action;
    try {
        sessionStorage.setItem(PENDING_CHECKOUT_ACTION_KEY, JSON.stringify(action));
    } catch (error) {
        console.warn('Could not save the pending checkout action:', error);
    }
}

function clearPendingCheckoutAction() {
    pendingCheckoutAction = null;
    try {
        sessionStorage.removeItem(PENDING_CHECKOUT_ACTION_KEY);
    } catch (error) {
        console.warn('Could not clear the pending checkout action:', error);
    }
}

function getStoredCheckoutAction() {
    if (pendingCheckoutAction) return pendingCheckoutAction;
    try {
        const action = JSON.parse(sessionStorage.getItem(PENDING_CHECKOUT_ACTION_KEY) || 'null');
        if (action?.type === 'book' && typeof action.workId === 'string') return action;
        if (action?.type === 'subscription' && typeof action.planId === 'string') return action;
    } catch (error) {
        console.warn('Could not restore the pending checkout action:', error);
    }
    return null;
}

function showCheckoutOtpModal(email = '') {
    if (!checkoutOtpModal) {
        alert('Email verification is unavailable. Please refresh and try again.');
        return;
    }
    setCheckoutOtpError();
    checkoutOtpEmailValue = '';
    if (checkoutOtpEmail) {
        checkoutOtpEmail.value = email;
        checkoutOtpEmail.readOnly = false;
    }
    if (checkoutOtpCode) checkoutOtpCode.value = '';
    if (checkoutOtpCodeSection) checkoutOtpCodeSection.hidden = true;
    if (sendCheckoutOtpButton) sendCheckoutOtpButton.hidden = false;
    if (resendCheckoutOtpButton) resendCheckoutOtpButton.hidden = true;
    if (verifyCheckoutOtpButton) verifyCheckoutOtpButton.hidden = true;
    warmCheckoutBackend();
    checkoutOtpModal.style.display = 'flex';
    checkoutOtpEmail?.focus();
}

function hideCheckoutOtpModal() {
    if (checkoutOtpModal) checkoutOtpModal.style.display = 'none';
    if (checkoutOtpCooldownInterval) {
        clearInterval(checkoutOtpCooldownInterval);
        checkoutOtpCooldownInterval = null;
    }
}

function startCheckoutOtpCooldown(email) {
    const key = `checkout_otp_last_sent:${email}`;
    const updateCountdown = () => {
        let sentAt = 0;
        try {
            sentAt = Number(sessionStorage.getItem(key)) || 0;
        } catch (error) {
            console.warn('Could not read the email verification resend cooldown:', error);
        }
        const remainingSeconds = Math.max(0, Math.ceil((sentAt + 60000 - Date.now()) / 1000));
        if (resendCheckoutOtpButton) {
            resendCheckoutOtpButton.disabled = remainingSeconds > 0;
            resendCheckoutOtpButton.textContent = remainingSeconds > 0
                ? `Resend code in ${remainingSeconds}s`
                : 'Resend code';
        }
        if (remainingSeconds === 0 && checkoutOtpCooldownInterval) {
            clearInterval(checkoutOtpCooldownInterval);
            checkoutOtpCooldownInterval = null;
        }
    };
    if (checkoutOtpCooldownInterval) clearInterval(checkoutOtpCooldownInterval);
    updateCountdown();
    checkoutOtpCooldownInterval = setInterval(updateCountdown, 1000);
}

async function sendCheckoutOtp() {
    const email = String(checkoutOtpEmail?.value || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        setCheckoutOtpError('Enter a valid email address.');
        return;
    }
    const cooldownKey = `checkout_otp_last_sent:${email}`;
    let lastSentAt = 0;
    try {
        lastSentAt = Number(sessionStorage.getItem(cooldownKey)) || 0;
    } catch (error) {
        console.warn('Could not check the email verification resend cooldown:', error);
    }
    if (Date.now() - lastSentAt < 60000) {
        setCheckoutOtpError('Please wait 60 seconds before requesting another code.');
        startCheckoutOtpCooldown(email);
        return;
    }

    setCheckoutOtpError();
    if (sendCheckoutOtpButton) sendCheckoutOtpButton.disabled = true;
    if (resendCheckoutOtpButton) resendCheckoutOtpButton.disabled = true;
    try {
        const { error } = await supabaseClient.auth.signInWithOtp({
            email,
            options: { shouldCreateUser: true }
        });
        if (error) throw error;

        checkoutOtpEmailValue = email;
        if (checkoutOtpEmail) checkoutOtpEmail.readOnly = true;
        if (checkoutOtpCodeSection) checkoutOtpCodeSection.hidden = false;
        if (sendCheckoutOtpButton) sendCheckoutOtpButton.hidden = true;
        if (resendCheckoutOtpButton) resendCheckoutOtpButton.hidden = false;
        if (verifyCheckoutOtpButton) verifyCheckoutOtpButton.hidden = false;
        try {
            sessionStorage.setItem(cooldownKey, String(Date.now()));
        } catch (error) {
            console.warn('Could not save the email verification resend cooldown:', error);
        }
        startCheckoutOtpCooldown(email);
        checkoutOtpCode?.focus();
    } catch (error) {
        console.error('Checkout OTP send failed:', error);
        setCheckoutOtpError(error.message || 'Could not send the verification code. Please try again.');
    } finally {
        if (sendCheckoutOtpButton) sendCheckoutOtpButton.disabled = false;
        if (resendCheckoutOtpButton && !resendCheckoutOtpButton.disabled) {
            resendCheckoutOtpButton.disabled = false;
        }
    }
}

async function initializeCheckoutAction(action, session, alreadyLocked = false) {
    if (isInitializingCheckout && !alreadyLocked) return;
    if (!alreadyLocked) {
        isInitializingCheckout = true;
        setCheckoutButtonsDisabled(true);
        showCheckoutTransition('Preparing secure Paystack checkout...');
    }
    if (!session?.access_token) {
        releaseCheckoutLock();
        showCheckoutOtpModal();
        return;
    }
    const requestBody = action.type === 'book'
        ? { type: 'book', workId: action.workId }
        : { type: 'subscription', planId: action.planId };
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    try {
        const response = await fetch(`${BACKEND_API_BASE_URL}/payments/initialize`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${session.access_token}`
            },
            body: JSON.stringify(requestBody),
            signal: controller.signal
        });
        const checkout = await readBackendApiResponse(response, 'Start Paystack checkout');
        if (typeof checkout.authorization_url !== 'string' || !checkout.authorization_url) {
            throw new Error('Paystack did not return a checkout URL.');
        }
        clearTimeout(timeoutId);
        updateCheckoutTransition("Redirecting to Paystack — please don't refresh or press Back.");
        clearPendingCheckoutAction();
        window.location.href = checkout.authorization_url;
    } catch (error) {
        clearTimeout(timeoutId);
        clearPendingCheckoutAction();
        releaseCheckoutLock();
        console.error('Could not initialize Paystack checkout:', error);
        const message = error.name === 'AbortError'
            ? 'Checkout is taking too long to connect. Please try again.'
            : error.message || 'Could not start checkout. Please try again.';
        alert(`${message} Select Buy or Subscribe to retry.`);
    }
}

async function beginCheckoutAction(action) {
    if (isInitializingCheckout) return;
    setPendingCheckoutAction(action);
    isInitializingCheckout = true;
    setCheckoutButtonsDisabled(true);
    showCheckoutTransition('Preparing secure Paystack checkout...');
    try {
        const { data: { session }, error } = await supabaseClient.auth.getSession();
        if (error) throw error;
        if (session?.access_token) {
            await initializeCheckoutAction(action, session, true);
        } else {
            releaseCheckoutLock();
            showCheckoutOtpModal();
        }
    } catch (error) {
        clearPendingCheckoutAction();
        releaseCheckoutLock();
        console.error('Could not read the current checkout session:', error);
        alert(error.message || 'Could not check your sign-in status. Please try again.');
    }
}

async function verifyCheckoutOtp() {
    if (isInitializingCheckout) return;
    const token = String(checkoutOtpCode?.value || '').trim();
    if (!checkoutOtpEmailValue || !/^\d{6}$/.test(token)) {
        setCheckoutOtpError('Enter the 6-digit code sent to your email.');
        return;
    }
    setCheckoutOtpError();
    isInitializingCheckout = true;
    setCheckoutButtonsDisabled(true);
    showCheckoutTransition('Verifying your email...');
    if (verifyCheckoutOtpButton) verifyCheckoutOtpButton.disabled = true;
    try {
        const { data, error } = await supabaseClient.auth.verifyOtp({
            email: checkoutOtpEmailValue,
            token,
            type: 'email'
        });
        if (error) throw error;
        const session = data.session || (await supabaseClient.auth.getSession()).data.session;
        if (!session?.access_token || session.user?.email?.trim().toLowerCase() !== checkoutOtpEmailValue) {
            throw new Error('Email verification did not create a matching signed-in session.');
        }

        const action = getStoredCheckoutAction();
        if (!action) throw new Error('Your checkout request expired. Please select Buy or Subscribe again.');
        hideCheckoutOtpModal();
        updateCheckoutTransition('Email verified! Opening secure Paystack checkout...');
        await initializeCheckoutAction(action, session, true);
    } catch (error) {
        releaseCheckoutLock();
        console.error('Checkout OTP verification failed:', error);
        setCheckoutOtpError(error.message || 'That code is invalid or expired. Check it and try again.');
    } finally {
        if (verifyCheckoutOtpButton) verifyCheckoutOtpButton.disabled = false;
    }
}

sendCheckoutOtpButton?.addEventListener('click', () => void sendCheckoutOtp());
resendCheckoutOtpButton?.addEventListener('click', () => void sendCheckoutOtp());
verifyCheckoutOtpButton?.addEventListener('click', () => void verifyCheckoutOtp());
document.getElementById('cancelCheckoutOtpBtn')?.addEventListener('click', () => {
    hideCheckoutOtpModal();
    clearPendingCheckoutAction();
});
checkoutOtpCode?.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
        event.preventDefault();
        void verifyCheckoutOtp();
    }
});

window.addEventListener('DOMContentLoaded', async () => {
    const action = getStoredCheckoutAction();
    if (!action) return;
    await beginCheckoutAction(action);
});

window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    releaseCheckoutLock();
    if (verifyCheckoutOtpButton) verifyCheckoutOtpButton.disabled = false;
});

function initiateSubscription() {
    return beginCheckoutAction({
        type: 'subscription',
        planId: CHECKOUT_SUBSCRIPTION_PLAN_ID
    });
}

document.addEventListener('click', (e) => {
    const target = e.target;
    const subBtn = target.closest('.subscribe-btn, #subscribe-btn, #sidebar-subscribe-btn, #reader-subscribe-btn, #modal-pay-btn');

    if (subBtn) {
        e.preventDefault();
        initiateSubscription();
    }
});

async function openWorkOrChapter(work) {
    const isSubscribed = currentUserProfile?.is_subscribed;

    if (work.status === 'unfinished' && !isSubscribed) {
        showPaywallModal(work.title);
        return;
    }

    loadReaderView(work);
}

function showPaywallModal(bookTitle) {
    const modal = document.getElementById('paywall-modal');
    if (modal) {
        const titleEl = document.getElementById('paywall-book-title');
        if (titleEl) titleEl.innerText = bookTitle;
        modal.classList.remove('hidden');
        modal.classList.add('active');
    }
}

function closePaywallModal() {
    const modal = document.getElementById('paywall-modal');
    if (modal) {
        modal.classList.add('hidden');
        modal.classList.remove('active');
    }
}

document.getElementById('modal-pay-btn')?.addEventListener('click', () => {
    closePaywallModal();
    if (typeof initiateSubscription === 'function') {
        initiateSubscription();
    } else {
        document.getElementById('subscribe-btn')?.click();
    }
});

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js')
            .then((reg) => console.log('Service Worker registered:', reg.scope))
            .catch((err) => console.error('Service Worker registration failed:', err));
    });
}

document.addEventListener('click', (e) => {
    const target = e.target;
    if (target && (target.id === 'reader-subscribe-btn' || target.innerText?.includes('Subscribe'))) {
        e.preventDefault();

        const dashboardBtn = document.getElementById('subscribe-btn');
        if (dashboardBtn) {
            dashboardBtn.click();
        } else if (typeof initiateSubscription === 'function') {
            initiateSubscription();
        }
    }
});

const sidebarDrawer = document.getElementById('sidebar-drawer');
const sidebarOverlay = document.getElementById('sidebar-overlay');
const menuToggleBtn = document.getElementById('menu-toggle-btn');
const closeDrawerBtn = document.getElementById('close-drawer-btn');

function openDrawer() {
    sidebarDrawer?.classList.add('open');
    sidebarOverlay?.classList.add('active');
    updateDrawerSubscriptionState();
}

function closeDrawer() {
    sidebarDrawer?.classList.remove('open');
    sidebarOverlay?.classList.remove('active');
}

menuToggleBtn?.addEventListener('click', openDrawer);
closeDrawerBtn?.addEventListener('click', closeDrawer);
sidebarOverlay?.addEventListener('click', closeDrawer);

let edgeStartX = 0;
document.addEventListener('touchstart', (e) => {
    edgeStartX = e.touches[0].clientX;
}, { passive: true });

document.addEventListener('touchend', (e) => {
    const edgeEndX = e.changedTouches[0].clientX;
    if (!readerView.classList.contains('hidden') &&
        !currentReaderIsComic && currentReadingLayout === 'horizontal') return;
    if (edgeStartX < 30 && edgeEndX - edgeStartX > 60) {
        openDrawer();
    }
}, { passive: true });

async function updateDrawerSubscriptionState() {
    const subBtn = document.getElementById('sidebar-subscribe-btn');
    const emailDisplay = document.getElementById('user-email-display');

    const { data: { session } } = await supabaseClient.auth.getSession();

    let isSubscribed = false;
    let userEmail = '';

    if (session?.user) {
        userEmail = session.user.email;

        const { data: profile } = await supabaseClient
            .from('profiles')
            .select('is_subscribed')
            .eq('id', session.user.id)
            .single();

        isSubscribed = profile?.is_subscribed || false;

        localStorage.setItem('userEmail', userEmail);
        localStorage.setItem('isSubscribed', isSubscribed ? 'true' : 'false');
    }

    if (isSubscribed) {
        if (emailDisplay) {
            emailDisplay.textContent = userEmail;
        }
        if (subBtn) {
            subBtn.textContent = '👑 Premium User';
            subBtn.classList.add('premium-user');
            subBtn.onclick = null;
        }
    } else {
        if (emailDisplay) {
            emailDisplay.textContent = session?.user ? userEmail : 'Welcome, Reader!';
        }
        if (subBtn) {
            subBtn.textContent = 'Subscribe for ₦1,000/month';
            subBtn.classList.remove('premium-user');
            subBtn.onclick = (e) => {
                e.stopPropagation();
                closeDrawer();
                if (typeof initiateSubscription === 'function') {
                    initiateSubscription();
                }
            };
        }
    }

    renderSignOutButton(Boolean(session?.user));
}

function renderSignOutButton(isSignedIn) {
    let authBtn = document.getElementById('sidebar-auth-action-btn');
    const drawerContainer = document.querySelector('.drawer') || document.querySelector('.sidebar-drawer');

    if (!authBtn && drawerContainer) {
        authBtn = document.createElement('button');
        authBtn.id = 'sidebar-auth-action-btn';
        authBtn.style.cssText = 'margin-top: 15px; width: 100%; padding: 10px; cursor: pointer;';
        drawerContainer.appendChild(authBtn);
    }

    if (!authBtn) return;

    if (isSignedIn) {
        authBtn.textContent = '🚪 Sign Out';
        authBtn.onclick = (e) => {
            e.stopPropagation();
            handleSignOut();
        };
    } else {
        authBtn.textContent = '🔑 Already have access? Log In';
        authBtn.onclick = (e) => {
            e.stopPropagation();
            closeDrawer();
            promptSubscriberSignIn();
        };
    }
}

async function handleSignOut() {
    if (confirm("Are you sure you want to sign out?")) {
        await flushReadingProgress(true);
        await invalidateR2ComicReaderSession().cleanupPromise;
        clearR2ComicSignedUrlCache();
        try {
            await clearR2ComicPageCache();
        } catch (error) {
            console.error('Could not clear the rendered comic page cache:', error);
        }
        await supabaseClient.auth.signOut();
        localStorage.clear();
        alert("Signed out successfully.");
        window.location.reload();
    }
}

async function promptSubscriberSignIn() {
    showEmailModal("Sign In", "Enter your email address to receive a 6-digit access code:", async (email) => {
        if (email && email.includes('@')) {
            const cleanEmail = email.trim().toLowerCase();
            currentPendingEmail = cleanEmail;

            const { error } = await supabaseClient.auth.signInWithOtp({
                email: cleanEmail,
                options: { shouldCreateUser: false }
            });

            if (!error) {
                showOtpModal(cleanEmail);
            } else {
                alert("Error sending code: " + (error.message || "Please check the email address and try again."));
            }
        } else if (email) {
            alert("Please enter a valid email address.");
        }
    });
}

document.addEventListener('DOMContentLoaded', async () => {
    supabaseClient.auth.onAuthStateChange(async (event, session) => {
        if (session) {
            if (typeof updateDrawerSubscriptionState === 'function') {
                await updateDrawerSubscriptionState();
            }
            if (typeof renderCurrentChapter === 'function') {
                renderCurrentChapter();
            }
        }
        if (typeof fetchWorks === 'function') {
            fetchWorks('all');
        }
    });

    const addResourceModal = document.getElementById('add-resource-modal');
    const openResourceBtn = document.getElementById('open-add-resource-btn');
    const closeResourceBtn = document.getElementById('close-resource-modal-btn');
    const resourceForm = document.getElementById('resource-modal-form');

    openResourceBtn?.addEventListener('click', async (e) => {
        e.preventDefault();
        if (typeof closeDrawer === 'function') {
            closeDrawer();
        }
        try {
            const activeSupabase = window.supabaseClient || supabaseClient;
            let session = null;
            if (activeSupabase && activeSupabase.auth) {
                const { data } = await activeSupabase.auth.getSession();
                session = data?.session;
            }

            if (!session || !session.user) {
                alert('You must be signed in to submit texts to the corpus catalog.');
                return;
            }

            const userId = session.user.id;

            const { data: profile, error } = await activeSupabase
                .from('profiles')
                .select('paystack_subaccount_code, payout_region, intl_payout_details')
                .eq('id', userId)
                .single();

            if (error) {
                console.error('Error checking author profile:', error);
            }

            const hasPayoutAccount = profile?.paystack_subaccount_code ||
                (profile?.payout_region === 'international' && profile?.intl_payout_details);

            if (!hasPayoutAccount) {
                if (typeof openBankOnboardingModal === 'function') {
                    openBankOnboardingModal(userId, session.user.email);
                } else {
                    alert('Please link your bank account to start publishing paid resources.');
                }
            } else {
                if (addResourceModal) {
                    addResourceModal.style.display = 'flex';
                }
            }

        } catch (err) {
            console.error('Error opening modal:', err);
        }
    });

    closeResourceBtn?.addEventListener('click', () => {
        if (addResourceModal) addResourceModal.style.display = 'none';
    });

    resourceModalForm?.addEventListener('submit', async (e) => {
        e.preventDefault();

        const category = document.getElementById('modal-corpus-category').value;
        const isComic = category && category.toLowerCase() === 'comic';
        const documentFile = document.getElementById('documentImportFileInput')?.files?.[0];

        if (!WORK_CATEGORY_VALUES.includes(category)) {
            return alert('Choose a valid work category.');
        }
        if (documentFile && documentFile.size > MAX_BOOK_UPLOAD_BYTES) {
            return alert('The selected document exceeds the 150 MiB limit.');
        }
        if (documentFile) {
            const extension = documentFile.name.split('.').pop()?.toLowerCase();
            if (!['pdf', 'docx'].includes(extension) || (isComic && extension !== 'pdf')) {
                return alert('Choose a PDF or DOCX file for text works. Comic imports require a PDF.');
            }
        }

        if (documentFile && documentFile.size > LARGE_BOOK_UPLOAD_THRESHOLD_BYTES) {
            if (!largeUploadAcknowledgment?.checked) {
                largeUploadAcknowledgment?.focus();
                return alert('Confirm that you understand the slow loading and data-use impact before submitting this file.');
            }
            const confirmed = await confirmLargeUpload();
            if (!confirmed) return;
        }

        if (isComic && !documentFile && (!selectedComicFiles || selectedComicFiles.length === 0)) {
            return alert('Please select comic page images to upload.');
        }

        const submitBtn = resourceModalForm.querySelector('button[type="submit"]');
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Saving work...';
        }

        try {
            const activeSupabase = window.supabaseClient || supabaseClient;
            const { data: { session } } = await activeSupabase.auth.getSession();
            const currentUserId = session?.user?.id;

            if (!currentUserId) {
                alert('You must be logged in to publish a work.');
                if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Submit'; }
                return;
            }

            const title = document.getElementById('modal-corpus-title').value;
            const author = document.getElementById('modal-corpus-author').value;
            const description = document.getElementById('modal-corpus-description')?.value;
            const accessType = document.getElementById('modal-corpus-access')?.value;
            const price = parseFloat(document.getElementById('modal-corpus-price')?.value) || 0;

            if (documentFile) {
                if (submitBtn) submitBtn.textContent = 'Creating imported book...';
                const generatedSlug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
                await ensureWorkTitleAvailable(activeSupabase, title, generatedSlug);
                console.log('[book-import] Creating work record', {
                    title,
                    category,
                    sourceFileName: documentFile.name,
                    sourceFileMimeType: documentFile.type || null,
                    sourceFileSize: documentFile.size
                });
                let coverUrl = '';
                const coverInput = document.getElementById('modal-corpus-cover');
                const coverFile = coverInput?.files?.[0];
                if (coverFile) {
                    const extension = coverFile.name.split('.').pop()?.toLowerCase() || 'img';
                    const coverPath = `cover_${Date.now()}_${Math.random().toString(36).slice(2)}.${extension}`;
                    const { error: coverError } = await activeSupabase.storage
                        .from('covers')
                        .upload(coverPath, coverFile);
                    if (coverError) throw coverError;
                    coverUrl = activeSupabase.storage.from('covers').getPublicUrl(coverPath).data.publicUrl;
                }

                const { data: workData, error: workError } = await activeSupabase
                    .from('works')
                    .insert({
                        title,
                        slug: generatedSlug,
                        author,
                        author_id: currentUserId,
                        category,
                        description,
                        cover_url: coverUrl,
                        access_type: accessType,
                        price,
                        status: 'pending'
                    })
                    .select()
                    .single();
                if (workError) throw workError;
                trackEvent('submit_work', {
                    work_id: workData.id,
                    work_title: workData.title,
                    category: workData.category
                });
                console.log('[book-import] Work record created', { workId: workData.id, category });

                const extension = documentFile.name.split('.').pop().toLowerCase();
                const sourceFileType = extension;
                let sourceFilePath;
                let sourceFileProvider = 'supabase';
                try {
                    if (documentFile.size > LARGE_BOOK_UPLOAD_THRESHOLD_BYTES) {
                        if (submitBtn) submitBtn.textContent = 'Uploading large book to secure storage...';
                        const presignResponse = await fetch(`${BACKEND_API_BASE_URL}/author/presign-book-upload`, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                Authorization: `Bearer ${session.access_token}`
                            },
                            body: JSON.stringify({
                                workId: workData.id,
                                fileName: documentFile.name,
                                fileType: sourceFileType,
                                fileSize: documentFile.size
                            })
                        });
                        const uploadDetails = await readBackendApiResponse(presignResponse, 'Prepare large book upload');
                        sourceFilePath = uploadDetails.objectKey;
                        sourceFileProvider = uploadDetails.provider;
                        console.log('[book-import] R2 direct upload started', {
                            sourceFilePath,
                            size: documentFile.size
                        });
                        await uploadBookToR2(uploadDetails.uploadUrl, uploadDetails.contentType, documentFile);
                        console.log('[book-import] R2 direct upload finished', { sourceFilePath });
                        setDocumentUploadProgress(documentFile.size, documentFile.size);
                        if (documentUploadProgressText) {
                            documentUploadProgressText.textContent = 'Upload complete. Finalizing import...';
                        }
                    } else {
                        if (submitBtn) submitBtn.textContent = 'Uploading source file...';
                        const safeFileName = documentFile.name.replace(/[^\w.-]+/g, '_') || `source.${extension}`;
                        sourceFilePath = `${currentUserId}/${workData.id}/${Date.now()}_${safeFileName}`;
                        console.log('[book-import] book-uploads storage upload started', {
                            sourceFilePath,
                            originalname: documentFile.name,
                            mimetype: documentFile.type || null,
                            size: documentFile.size
                        });
                        const { error: sourceUploadError } = await activeSupabase.storage
                            .from('book-uploads')
                            .upload(sourceFilePath, documentFile, {
                                contentType: documentFile.type || (extension === 'pdf'
                                    ? 'application/pdf'
                                    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
                                upsert: false
                            });
                        if (sourceUploadError) throw sourceUploadError;
                        console.log('[book-import] book-uploads storage upload finished', { sourceFilePath });
                    }
                } catch (sourceUploadError) {
                    console.error(`[book-import] ${sourceFileProvider} source upload failed`, sourceUploadError);
                    const { error: cleanupError } = await activeSupabase
                        .from('works')
                        .delete()
                        .eq('id', workData.id);
                    if (cleanupError) console.error('Failed to remove work after source upload failed:', cleanupError);
                    throw sourceUploadError;
                }

                if (submitBtn) submitBtn.textContent = 'Extracting book content...';
                const { data: { session: activeSession } } = await activeSupabase.auth.getSession();
                if (!activeSession?.access_token) {
                    throw new Error('Your session expired. Sign in again to finish importing this document.');
                }

                const importController = new AbortController();
                const importTimeout = setTimeout(() => importController.abort(), 16 * 60 * 1000);
                let importResponse;
                try {
                    importResponse = await fetch(`${BACKEND_API_BASE_URL}/import-book`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: `Bearer ${activeSession.access_token}`
                        },
                        body: JSON.stringify({
                            workId: workData.id,
                            sourceFilePath,
                            sourceFileType,
                            sourceFileProvider,
                            sourceFileName: documentFile.name,
                            sourceFileMimeType: documentFile.type,
                            sourceFileSize: documentFile.size
                        }),
                        signal: importController.signal
                    });
                } catch (error) {
                    if (importController.signal.aborted) {
                        throw new Error(`Network request to ${BACKEND_API_BASE_URL}/import-book timed out. Check the production backend logs, then retry.`);
                    }
                    if (error instanceof TypeError) {
                        throw new Error(`Network request to ${BACKEND_API_BASE_URL}/import-book failed: ${error.message || 'the browser could not reach the server.'}`);
                    }
                    throw error;
                } finally {
                    clearTimeout(importTimeout);
                }
                const importResult = await readBackendApiResponse(importResponse, 'Document import');
                setDocumentUploadProgress(0, 0, false);

                resourceModalForm.reset();
                selectedComicFiles = [];
                const addResourceModal = document.getElementById('add-resource-modal');
                if (addResourceModal) addResourceModal.style.display = 'none';
                toggleCorpusInputFields();

                const { data: importedWork, error: importedWorkError } = await activeSupabase
                    .from('works')
                    .select('*')
                    .eq('id', workData.id)
                    .single();
                if (importedWorkError) throw importedWorkError;

                if (typeof window.openAuthorDashboard !== 'function') {
                    throw new Error('The imported book editor is unavailable. Reopen this work from your author dashboard.');
                }
                await window.openAuthorDashboard(importedWork);
                alert(importResult.readerMode === 'source-pdf'
                    ? 'Import complete. The comic PDF is ready for browser-based reading. Review the work details and submit it for approval.'
                    : `Import complete. Review and edit the ${category === 'comic' ? 'comic pages' : 'chapters'} before publishing.`);
                return;
            }

            if (isComic) {
                const generatedSlug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
                await ensureWorkTitleAvailable(activeSupabase, title, generatedSlug);

                const { data: workData, error: workError } = await activeSupabase
                    .from('works')
                    .insert({
                        title,
                        slug: generatedSlug,
                        author,
                        author_id: currentUserId,
                        category: 'comic',
                        description,
                        access_type: accessType,
                        price
                    })
                    .select()
                    .single();

                if (workError) throw workError;
                const activeWorkId = workData.id;
                trackEvent('submit_work', {
                    work_id: workData.id,
                    work_title: workData.title,
                    category: workData.category
                });

                if (submitBtn) submitBtn.textContent = 'Uploading comic pages...';
                const comicFilesArray = Array.from(selectedComicFiles);
                comicFilesArray.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

                for (let i = 0; i < comicFilesArray.length; i++) {
                    const file = comicFilesArray[i];
                    const pageNum = i + 1;
                    const uniqueFilePath = `${activeWorkId}/chap_1/page_${pageNum}_${Date.now()}`;

                    const { error: storageError } = await activeSupabase.storage
                        .from('comic-pages')
                        .upload(uniqueFilePath, file);

                    if (storageError) continue;

                    const { data: publicUrlData } = activeSupabase.storage
                        .from('comic-pages')
                        .getPublicUrl(uniqueFilePath);

                    const { data: insertedPage, error: insertErr } = await activeSupabase
                        .from('comic_pages')
                        .insert({
                            book_id: activeWorkId,
                            chapter_number: 1,
                            page_number: pageNum,
                            image_url: publicUrlData.publicUrl,
                            created_at: new Date().toISOString()
                        })
                        .select()
                        .single();

                    if (insertErr) {
                        console.error('Insert error:', insertErr);
                    }
                }

                alert('Comic book and pages successfully stored!');
                window.location.reload();

            } else {
                // --- REGULAR NOVEL / TEXT / GRAMMAR UPLOAD PATH ---
                await ensureWorkTitleAvailable(activeSupabase, title, getCorpusSlug(title));
                let coverUrl = '';
                const fileInput = document.getElementById('modal-corpus-cover');
                if (fileInput && fileInput.files && fileInput.files.length > 0) {
                    const file = fileInput.files[0];
                    const fileName = `cover_${Date.now()}_${Math.random().toString(36).substring(2)}.${file.name.split('.').pop()}`;

                    const { error: uploadError } = await activeSupabase.storage
                        .from('covers')
                        .upload(fileName, file);

                    if (uploadError) {
                        alert('Error uploading cover image: ' + uploadError.message);
                        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Submit'; }
                        return;
                    }

                    const { data: publicData } = activeSupabase.storage
                        .from('covers')
                        .getPublicUrl(fileName);
                    coverUrl = publicData.publicUrl;
                }

                const content = document.getElementById('modal-corpus-content').value;

                await handleTextSubmission(
                    activeSupabase,
                    title,
                    author,
                    category,
                    content,
                    description,
                    coverUrl,
                    accessType,
                    price,
                    currentUserId
                );

                resourceModalForm.reset();
                const addResourceModal = document.getElementById('add-resource-modal');
                if (addResourceModal) addResourceModal.style.display = 'none';

                alert('Thank you! Your submission has been sent.');
                window.location.reload();
            }

        } catch (err) {
            setDocumentUploadProgress(0, 0, false);
            console.error('Submission error:', err);
            alert(getWorkSaveErrorMessage(err));
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Submit';
            }
        }
    });

    if (typeof updateDrawerSubscriptionState === 'function') {
        updateDrawerSubscriptionState();
    }
});

let onEmailSubmitCallback = null;

function showEmailModal(title, description, callback) {
    const modal = document.getElementById('emailModal');
    const titleEl = document.getElementById('emailModalTitle');
    const descEl = document.getElementById('emailModalDesc');
    const input = document.getElementById('emailModalInput');

    if (titleEl) titleEl.textContent = title;
    if (descEl) descEl.textContent = description;
    if (input) {
        input.value = '';
        setTimeout(() => input.focus(), 100);
    }

    onEmailSubmitCallback = callback;
    if (modal) modal.style.display = 'flex';
}

function hideEmailModal() {
    const modal = document.getElementById('emailModal');
    if (modal) modal.style.display = 'none';
    onEmailSubmitCallback = null;
}

document.addEventListener('DOMContentLoaded', () => {
    const submitEmailBtn = document.getElementById('submitEmailBtn');
    const cancelEmailBtn = document.getElementById('cancelEmailBtn');
    const emailInput = document.getElementById('emailModalInput');

    if (submitEmailBtn) {
        submitEmailBtn.addEventListener('click', () => {
            const val = emailInput ? emailInput.value.trim() : '';
            if (val && onEmailSubmitCallback) {
                const cb = onEmailSubmitCallback;
                hideEmailModal();
                cb(val);
            }
        });
    }

    if (cancelEmailBtn) {
        cancelEmailBtn.addEventListener('click', hideEmailModal);
    }
});


async function sendMagicLink(userEmail) {
    try {
        const { error } = await supabaseClient.auth.signInWithOtp({
            email: userEmail,
            options: { shouldCreateUser: true }
        });

        if (error) throw error;

        currentPendingEmail = userEmail;
        showOtpModal(userEmail);
        return true;
    } catch (err) {
        console.error("OTP send error:", err);
        alert(`Error: ${err.message}`);
        return false;
    }
}

function showOtpModal(email) {
    if (email) {
        currentPendingEmail = email.trim().toLowerCase();
    }

    const modal = document.getElementById('otpModal');
    const emailDisplay = document.getElementById('otpEmailDisplay');
    const input = document.getElementById('otpCodeInput');

    if (emailDisplay) emailDisplay.textContent = currentPendingEmail || email;
    if (input) input.value = '';
    if (modal) modal.style.display = 'flex';
}

function hideOtpModal() {
    const modal = document.getElementById('otpModal');
    if (modal) modal.style.display = 'none';
}

document.addEventListener('DOMContentLoaded', () => {
    const submitBtn = document.getElementById('submitOtpBtn');
    const cancelBtn = document.getElementById('cancelOtpBtn');
    const input = document.getElementById('otpCodeInput');

    if (submitBtn) {
        submitBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            const code = input ? input.value.trim() : '';

            const emailToUse = currentPendingEmail ||
                (document.getElementById('otpEmailDisplay')?.textContent || '').trim();

            if (code.length === 6 && emailToUse) {
                await verifyOtpCode(emailToUse, code);
            } else if (!emailToUse) {
                alert("Session email lost. Please re-enter your email.");
            } else {
                alert("Please enter a valid 6-digit code.");
            }
        });
    }
    if (cancelBtn) {
        cancelBtn.addEventListener('click', hideOtpModal);
    }
});

async function verifyOtpCode(userEmail, token) {
    const emailToVerify = (userEmail || currentPendingEmail || '').trim().toLowerCase();
    const cleanToken = (token || '').trim();

    if (!emailToVerify || cleanToken.length !== 6) {
        alert("Please enter a valid 6-digit code.");
        return false;
    }

    const submitBtn = document.getElementById('submitOtpBtn');
    if (submitBtn) submitBtn.disabled = true;

    try {
        let signupVerified = false;
        let { data, error } = await supabaseClient.auth.verifyOtp({
            email: emailToVerify,
            token: cleanToken,
            type: 'magiclink'
        });

        if (error) {
            const signupAttempt = await supabaseClient.auth.verifyOtp({
                email: emailToVerify,
                token: cleanToken,
                type: 'signup'
            });
            data = signupAttempt.data;
            error = signupAttempt.error;
            signupVerified = !error;
        }

        if (error) throw error;

        const { data: sessionCheck } = await supabaseClient.auth.getSession();
        const activeUser = data?.user || sessionCheck?.session?.user;

        if (activeUser) {
            if (signupVerified) {
                const signupTrackingKey = `ga4_signup_tracked_${activeUser.id}`;
                if (!localStorage.getItem(signupTrackingKey)) {
                    trackEvent('sign_up', { method: 'email' });
                    localStorage.setItem(signupTrackingKey, 'true');
                }
            }

            alert("Successfully signed in! Welcome back 🎉");

            hideOtpModal();

            if (typeof updateDrawerSubscriptionState === 'function') await updateDrawerSubscriptionState();
            if (typeof renderCurrentChapter === 'function' && window.currentChapter) renderCurrentChapter();
            return true;
        }

    } catch (err) {
        console.error("OTP verification error:", err);

        const { data: finalCheck } = await supabaseClient.auth.getSession();
        if (finalCheck?.session?.user) {
            hideOtpModal();
            if (typeof updateDrawerSubscriptionState === 'function') await updateDrawerSubscriptionState();
            if (typeof renderCurrentChapter === 'function' && window.currentChapter) renderCurrentChapter();
            return true;
        }

        alert("Invalid or expired code. Please double-check and try again.");
        if (submitBtn) submitBtn.disabled = false;
        return false;
    }
}
supabaseClient.auth.onAuthStateChange(async (event, session) => {
    if (['INITIAL_SESSION', 'SIGNED_IN', 'USER_UPDATED', 'SIGNED_OUT'].includes(event)) {
        renderSavedBookState(session?.user);
        window.setTimeout(() => {
            void refreshResumeReadingButton();
        }, 0);
    }

    if ((event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && session) {

        if (typeof updateDrawerSubscriptionState === 'function') {
            await updateDrawerSubscriptionState();
        }

        if (typeof renderCurrentChapter === 'function') {
            renderCurrentChapter();
        }

        if (event === 'SIGNED_IN' && catalogView && !catalogView.classList.contains('hidden')) {
            window.setTimeout(() => fetchWorks(activeCategory), 0);
        }
    }
});

async function handleSubscriptionFlow(userEmail) {
    return initiateSubscription();
}

let deferredPrompt;
const installBtn = document.getElementById('pwa-install-btn');

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    if (installBtn) installBtn.style.display = 'block';
});

installBtn?.addEventListener('click', async (e) => {
    e.preventDefault();
    if (!deferredPrompt) return;

    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;

    if (outcome === 'accepted') {
    }
    deferredPrompt = null;
    installBtn.style.display = 'none';
});

function showReadingListModal() {
    const savedList = JSON.parse(localStorage.getItem('gleanword_reading_list') || '[]');

    let listContentHtml = '';

    if (savedList.length === 0) {
        listContentHtml = `
      <div style="text-align:center; padding: 20px 0; color:#888;">
        <p style="font-size:30px; margin-bottom:8px;">📚</p>
        <p>Your reading list is currently empty.</p>
        <p style="font-size:12px; color:#666;">Bookmark chapters while reading to save them here!</p>
      </div>
    `;
    } else {
        listContentHtml = '<ul style="list-style:none; padding:0; margin:0; text-align:left;">';
        savedList.forEach((item, index) => {
            const savedChapterIdx = item.chapterIndex || 0;
            const savedPageNumber = Number(item.pageNumber) || 0;
            listContentHtml += `
        <li style="display:flex; justify-content:space-between; align-items:center; padding:12px; background:#2a2a3c; margin-bottom:8px; border-radius:8px;">
          <div style="cursor:pointer; flex-grow:1;" data-reading-list-open="${item.id}" data-chapter-index="${savedChapterIdx}" data-page-number="${savedPageNumber}">
            <strong style="color:#fff; font-size:14px; display:block;">${item.title}</strong>
            <span style="font-size:11px; color:#aaa; text-transform:capitalize;">${item.category || 'Story'}</span>
          </div>
          <button type="button" data-reading-list-remove="${index}" style="background:transparent; border:none; color:#ff5555; cursor:pointer; font-weight:bold; font-size:16px; padding:4px 8px;">✕</button>
        </li>
      `;
        });
        listContentHtml += '</ul>';
    }

    const modalHtml = `
    <div id="reading-list-modal" style="position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; z-index:9999; padding:20px;">
      <div style="background:#1e1e2e; color:#fff; padding:24px; border-radius:16px; max-width:420px; width:100%; box-shadow:0 10px 30px rgba(0,0,0,0.5); border:1px solid #333;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:15px; border-bottom:1px solid #333; padding-bottom:10px;">
          <h3 style="margin:0; font-size:18px;">📖 My Reading List</h3>
          <button onclick="document.getElementById('reading-list-modal').remove()" style="background:transparent; border:none; color:#fff; font-size:18px; cursor:pointer;">✕</button>
        </div>
        ${listContentHtml}
      </div>
    </div>
  `;

    const existing = document.getElementById('reading-list-modal');
    if (existing) existing.remove();

    document.body.insertAdjacentHTML('beforeend', modalHtml);
    const modal = document.getElementById('reading-list-modal');
    modal?.querySelectorAll('[data-reading-list-open]').forEach(entry => {
        entry.addEventListener('click', () => {
            void openBookFromReadingList(
                entry.dataset.readingListOpen,
                Number(entry.dataset.chapterIndex) || 0,
                Number(entry.dataset.pageNumber) || 0
            );
        });
    });
    modal?.querySelectorAll('[data-reading-list-remove]').forEach(button => {
        button.addEventListener('click', () => {
            removeReadingListItem(Number(button.dataset.readingListRemove));
        });
    });
}

async function showSavedBooksModal() {
    const modal = document.getElementById('saved-books-modal');
    const list = document.getElementById('saved-books-list');
    if (!modal || !list) return;
    modal.style.display = 'flex';
    list.innerHTML = '<p style="opacity:.7; text-align:center;">Loading your saved books...</p>';

    const activeSupabase = window.supabaseClient || supabaseClient;
    const { data: { session } } = await activeSupabase.auth.getSession();
    if (!session?.user) {
        list.innerHTML = '<p style="opacity:.7; text-align:center;">Please log in to view your Saved Books.</p>';
        const loginButton = document.createElement('button');
        loginButton.type = 'button';
        loginButton.textContent = 'Log In';
        loginButton.style.cssText = 'display:block; margin:0 auto; padding:9px 16px; border:0; border-radius:6px; background:#6366f1; color:#fff; cursor:pointer;';
        loginButton.addEventListener('click', promptSubscriberSignIn);
        list.appendChild(loginButton);
        return;
    }

    renderSavedBookState(session.user);
    const ids = Array.from(savedBookIds);
    if (ids.length === 0) {
        list.innerHTML = '<p style="opacity:.7; text-align:center;">You have not saved any books yet.</p>';
        return;
    }

    try {
        const { data: works, error } = await activeSupabase
            .from('works')
            .select('*')
            .in('id', ids)
            .in('status', ['approved', 'Approved']);
        if (error) throw error;

        if (!works?.length) {
            list.innerHTML = '<p style="opacity:.7; text-align:center;">Your saved books are currently unavailable.</p>';
            return;
        }

        list.innerHTML = '';
        const visibleWorks = new Map(works.map((work) => [String(work.id), work]));
        ids.forEach((id) => {
            const work = visibleWorks.get(String(id));
            if (!work) return;
            const item = document.createElement('article');
            item.style.cssText = 'display:flex; align-items:center; gap:12px; padding:10px; background:rgba(255,255,255,.04); border:1px solid #333; border-radius:8px; cursor:pointer;';

            const cover = document.createElement('img');
            cover.src = work.cover_url || '/novel-512.png';
            cover.alt = '';
            cover.style.cssText = 'width:58px; aspect-ratio:2/3; object-fit:cover; border-radius:4px; flex-shrink:0;';

            const info = document.createElement('div');
            info.style.cssText = 'flex:1; min-width:0;';
            const title = document.createElement('strong');
            title.textContent = work.title || 'Untitled Book';
            title.style.cssText = 'display:block; margin-bottom:3px;';
            const author = document.createElement('span');
            author.textContent = `By ${work.author || work.author_name || 'GleanWord Author'}`;
            author.style.cssText = 'display:block; font-size:.85rem; opacity:.75;';
            const category = document.createElement('span');
            category.textContent = work.category || 'General';
            category.style.cssText = 'display:block; font-size:.8rem; opacity:.6; text-transform:capitalize;';
            const price = document.createElement('span');
            price.textContent = work.access_type === 'purchase'
                ? `₦${Number(work.price || 0).toLocaleString()} · Purchase`
                : work.access_type === 'subscription' ? 'GleanWord Pass' : 'Free';
            price.style.cssText = 'display:block; font-size:.8rem; color:#d4af37; margin-top:3px;';
            info.append(title, author, category, price);

            const removeButton = document.createElement('button');
            removeButton.type = 'button';
            removeButton.textContent = 'Remove';
            removeButton.setAttribute('aria-label', `Remove ${work.title || 'book'} from Saved Books`);
            removeButton.style.cssText = 'padding:7px 9px; background:transparent; border:1px solid #9f1239; color:#fda4af; border-radius:5px; cursor:pointer; flex-shrink:0;';
            removeButton.addEventListener('click', (event) => {
                event.stopPropagation();
                toggleSavedBook(work).then(() => showSavedBooksModal());
            });

            item.append(cover, info, removeButton);
            item.addEventListener('click', () => {
                modal.style.display = 'none';
                openCatalogWork(work);
            });
            list.appendChild(item);
        });

        if (!list.children.length) {
            list.innerHTML = '<p style="opacity:.7; text-align:center;">Your saved books are currently unavailable.</p>';
        }
    } catch (error) {
        console.error('Failed to load Saved Books:', error);
        list.innerHTML = '<p style="color:#ff6b6b; text-align:center;">Failed to load Saved Books. Please try again.</p>';
    }
}

async function openBookFromReadingList(workId, targetChapterIndex = 0, targetPageNumber = 0) {
    const modal = document.getElementById('reading-list-modal');
    if (modal) modal.remove();
    if (typeof closeDrawer === 'function') closeDrawer();

    try {
        const { data: work, error } = await supabaseClient
            .from('works')
            .select('*, profiles!author_id(paystack_subaccount_code, payout_region, intl_payout_details)')
            .eq('id', workId)
            .single();

        if (error || !work) {
            alert('Could not load this story. Please try again.');
            return;
        }

        const chapterIndex = Math.max(0, Number(targetChapterIndex) || 0);
        const matchingLocalProgress = getLocalProgressEntries(workId)
            .filter(progress => Number(progress.chapter_index) === chapterIndex)
            .sort((left, right) =>
                readingProgressTimestamp(right.last_read_at) -
                readingProgressTimestamp(left.last_read_at))[0];
        const resumeProgress = {
            ...(matchingLocalProgress || {}),
            work_id: workId,
            work_type: work.category || 'book',
            chapter_index: chapterIndex,
            chapter_label: matchingLocalProgress?.chapter_label || '',
            page_number: Math.max(1, Number(targetPageNumber) ||
                Number(matchingLocalProgress?.page_number) || 1),
            total_pages: matchingLocalProgress?.total_pages || null,
            last_read_at: matchingLocalProgress?.last_read_at || new Date().toISOString(),
            work_title: work.title,
            work_category: work.category
        };
        await openReaderForWork(work, { resumeProgress });
    } catch (err) {
        console.error('Error opening book from list:', err);
    }
}

function removeReadingListItem(index) {
    let savedList = JSON.parse(localStorage.getItem('gleanword_reading_list') || '[]');
    savedList.splice(index, 1);
    localStorage.setItem('gleanword_reading_list', JSON.stringify(savedList));
    showReadingListModal();
}

const readingListBtn = document.getElementById('drawer-reading-list-btn');
if (readingListBtn) {
    readingListBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (typeof closeDrawer === 'function') closeDrawer();
        showReadingListModal();
    });
}

const savedBooksNavBtn = document.getElementById('drawer-saved-books-btn');
const savedBooksProfileBtn = document.getElementById('btnViewSavedBooks');
const savedBooksModal = document.getElementById('saved-books-modal');
const closeSavedBooksModalBtn = document.getElementById('close-saved-books-modal-btn');
[closeSavedBooksModalBtn, savedBooksModal].forEach((element) => {
    element?.addEventListener('click', (event) => {
        if (element === closeSavedBooksModalBtn || event.target === savedBooksModal) {
            savedBooksModal.style.display = 'none';
        }
    });
});
[savedBooksNavBtn, savedBooksProfileBtn].forEach((button) => {
    button?.addEventListener('click', (event) => {
        event.preventDefault();
        if (typeof closeDrawer === 'function') closeDrawer();
        showSavedBooksModal();
    });
});

const profileNavBtn = document.getElementById('navProfile');
const profilePageView = document.getElementById('profilePageView');
const mainAppContainer = document.getElementById('mainAppContainer');
const backFromProfileBtn = document.getElementById('backFromProfileBtn');

if (profileNavBtn) {
    profileNavBtn.addEventListener('click', (e) => {
        e.preventDefault();

        if (typeof closeDrawer === 'function') closeDrawer();

        if (mainAppContainer) mainAppContainer.style.display = 'none';
        if (profilePageView) profilePageView.style.display = 'block';

        loadProfileData();
    });
}

if (backFromProfileBtn) {
    backFromProfileBtn.addEventListener('click', () => {
        if (profilePageView) profilePageView.style.display = 'none';
        if (mainAppContainer) mainAppContainer.style.display = 'block';
    });
}

async function loadProfileData() {
    const activeSupabase = window.supabaseClient || supabaseClient;
    const { data: { session } } = await activeSupabase.auth.getSession();

    const emailEl = document.getElementById('profileUserEmail');
    const statusTextEl = document.getElementById('profileStatusText');
    const subActionContainer = document.getElementById('profileSubscriptionActionContainer');
    const authorBadgeContainer = document.getElementById('authorBadgeContainer');

    if (!session || !session.user) {
        if (emailEl) emailEl.textContent = "Not logged in";
        return;
    }

    const user = session.user;
    const userId = user.id;

    if (emailEl) emailEl.textContent = user.email;
    if (subActionContainer) subActionContainer.innerHTML = '';
    if (authorBadgeContainer) authorBadgeContainer.innerHTML = '';

    let isSubscribed = false;
    try {
        const { data: profileData, error: profileError } = await activeSupabase
            .from('profiles')
            .select('is_subscribed')
            .eq('id', userId)
            .maybeSingle();

        if (!profileError && profileData) {
            isSubscribed = profileData.is_subscribed === true;
        }
    } catch (err) {
    }

    let hasPurchasedBooks = false;
    try {
        const { data: purchaseData, error: purchaseError } = await activeSupabase
            .from('user_purchases')
            .select('id')
            .eq('user_id', userId);

        if (!purchaseError && purchaseData && purchaseData.length > 0) {
            hasPurchasedBooks = true;
        }
    } catch (err) {
    }

    let isAuthor = false;
    try {
        const { data: authorWorks, error: authorError } = await activeSupabase
            .from('works')
            .select('id')
            .eq('author_id', userId);

        if (!authorError && authorWorks && authorWorks.length > 0) {
            isAuthor = true;
        }
    } catch (err) {
    }

    if (statusTextEl) {
        if (isSubscribed) {
            statusTextEl.textContent = "Active Subscriber";
        } else if (hasPurchasedBooks) {
            statusTextEl.textContent = "Book Purchaser";
        } else {
            statusTextEl.textContent = "Welcome, reader";
        }
    }

    if (subActionContainer) {
        if (isSubscribed) {
            subActionContainer.innerHTML = `
                <div style="background: #2e7d32; color: #fff; padding: 10px 16px; border-radius: 8px; font-weight: bold; font-size: 0.9rem;">
                    ✓ Premium User (Subscribed)
                </div>
            `;
        } else {
            subActionContainer.innerHTML = `
                <button id="btnProfileSubscribe" style="background: #6366f1; color: #fff; border: none; padding: 10px 16px; border-radius: 8px; font-weight: bold; cursor: pointer; width: 100%;">
                    Subscribe for ₦1,000 / month
                </button>
            `;
        }
    }

    if (authorBadgeContainer && isAuthor) {
        authorBadgeContainer.innerHTML = `
            <div style="margin-top: 10px; display: inline-block; background: #d97706; color: #fff; padding: 4px 14px; border-radius: 20px; font-size: 0.75rem; font-weight: bold; letter-spacing: 1px;">
                AUTHOR
            </div>
        `;
    }
}

document.addEventListener('DOMContentLoaded', () => {

    const btnEditBank = document.getElementById('btnEditBank');
    if (btnEditBank) {
        btnEditBank.addEventListener('click', async () => {
            const activeSupabase = window.supabaseClient || supabaseClient;
            const { data: { session } } = await activeSupabase.auth.getSession();

            if (!session || !session.user) {
                alert('Please sign in to manage your bank account.');
                return;
            }

            const { data: profile, error } = await activeSupabase
                .from('profiles')
                .select('paystack_subaccount_code, payout_region, intl_payout_details, account_number, bank_name')
                .eq('id', session.user.id)
                .maybeSingle();

            if (error) {
                console.error('Error fetching profile bank info:', error.message);
            }

            const hasPayoutAccount = profile?.paystack_subaccount_code ||
                (profile?.payout_region === 'international' && profile?.intl_payout_details);

            if (hasPayoutAccount) {
                const displayBank = document.getElementById('displayBankName');
                const displayAcct = document.getElementById('displayAccountNumber');

                if (displayBank) displayBank.textContent = profile.bank_name || 'Connected Bank';
                if (displayAcct) displayAcct.textContent = profile.account_number || profile.paystack_subaccount_code;

                const viewModal = document.getElementById('view-bank-modal');
                if (viewModal) viewModal.style.display = 'flex';
            } else {
                const bankModal = document.getElementById('bank-onboarding-modal');
                if (bankModal) bankModal.style.display = 'flex';
            }
        });
    }

    document.addEventListener('click', (e) => {
        const btn = e.target.closest('#triggerEditBankBtn');
        if (btn) {
            const viewModal = document.getElementById('view-bank-modal');
            const bankRegistrationModal = document.getElementById('bank-onboarding-modal');

            if (viewModal) {
                viewModal.style.display = 'none';
            }

            if (bankRegistrationModal) {
                bankRegistrationModal.style.display = 'flex';
            }
        }
    });

    document.addEventListener('click', (e) => {
        const closeBtn = e.target.closest('#closeViewBankBtn');
        if (closeBtn) {
            const viewModal = document.getElementById('view-bank-modal');
            if (viewModal) {
                viewModal.style.display = 'none';
            }
        }
    });

    const viewBankModalElement = document.getElementById('view-bank-modal');
    if (viewBankModalElement) {
        viewBankModalElement.addEventListener('click', (e) => {
            if (e.target === viewBankModalElement) {
                viewBankModalElement.style.display = 'none';
            }
        });
    }

    const btnManageBooks = document.getElementById('btnManageBooks');
    if (btnManageBooks) {
        btnManageBooks.addEventListener('click', async () => {
            const activeSupabase = window.supabaseClient || supabaseClient;
            const { data: { session } } = await activeSupabase.auth.getSession();

            if (!session || !session.user) {
                alert('You must be signed in to manage or publish books.');
                return;
            }

            const userId = session.user.id;
            const { data: userWorks, error: worksError } = await activeSupabase
                .from('works')
                .select('*')
                .eq('author_id', userId);

            if (worksError) {
                console.error('Error checking author works:', worksError.message);
            }

            if (userWorks && userWorks.length > 0) {
                window.currentAuthorWorks = userWorks;
                currentAuthorWorks = userWorks;
                if (userWorks.length === 1) {
                    openAuthorDashboard(userWorks[0]);
                } else {
                    renderBookSelectionModal(userWorks);
                }
                return;
            }

            const { data: profile, error: profileError } = await activeSupabase
                .from('profiles')
                .select('paystack_subaccount_code, payout_region, intl_payout_details')
                .eq('id', userId)
                .maybeSingle();

            const hasBankRegistered = profile?.paystack_subaccount_code ||
                (profile?.payout_region === 'international' && profile?.intl_payout_details);

            if (hasBankRegistered) {
                const resourceModal = document.getElementById('add-resource-modal');
                if (resourceModal) resourceModal.style.display = 'flex';
            } else {
                alert('Please link and register your payout bank account before publishing your first paid book.');
                const bankModal = document.getElementById('bank-onboarding-modal');
                if (bankModal) bankModal.style.display = 'flex';
            }
        });

        const closeAuthorEditorBtn = document.getElementById('closeAuthorEditorBtn');
        const authorEditorModal = document.getElementById('author-editor-modal');

        if (closeAuthorEditorBtn && authorEditorModal) {
            closeAuthorEditorBtn.addEventListener('click', () => {
                authorEditorModal.style.display = 'none';
            });
        }

        if (authorEditorModal) {
            authorEditorModal.addEventListener('click', (e) => {
                if (e.target === authorEditorModal) {
                    authorEditorModal.style.setProperty('display', 'none', 'important');
                }
            });
        }
    }

    let activeEditingWorkId = null;
    let activeWorkPurchaseCount = null;
    let activeEditingWork = null;

    async function manageAuthorWork(action, workId = activeEditingWorkId) {
        const activeSupabase = window.supabaseClient || supabaseClient;
        const { data: { session } } = await activeSupabase.auth.getSession();
        if (!session?.access_token) {
            throw new Error('Your session has expired. Please sign in again.');
        }

        const response = await fetch(`${BACKEND_API_BASE_URL}/author/manage-work`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${session.access_token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ workId, action })
        });
        return readBackendApiResponse(response, 'Work management');
    }

    async function loadAuthorWorkLifecycle(work) {
        const statusEl = document.getElementById('author-work-lifecycle-status');
        const messageEl = document.getElementById('author-work-lifecycle-message');
        const actionButtons = {
            unpublish: document.getElementById('author-unpublish-work-btn'),
            archive: document.getElementById('author-archive-work-btn'),
            republish: document.getElementById('author-republish-work-btn'),
            delete: document.getElementById('author-delete-work-btn')
        };
        Object.values(actionButtons).forEach(button => {
            if (button) button.style.display = 'none';
        });
        if (statusEl) statusEl.textContent = 'Checking work status…';
        if (messageEl) messageEl.textContent = 'Loading completed purchases…';

        try {
            const details = await manageAuthorWork('inspect', work.id);
            activeWorkPurchaseCount = details.purchaseCount;
            const statusLabels = {
                approved: 'Published',
                Approved: 'Published',
                pending: 'Pending review',
                unpublished: 'Unpublished',
                archived: 'Archived'
            };
            const isPublished = details.status === 'approved' || details.status === 'Approved';
            const hasPurchases = details.purchaseCount > 0;
            if (statusEl) {
                statusEl.textContent = `${statusLabels[details.status] || 'Work status'} · ${details.purchaseCount} completed purchase${details.purchaseCount === 1 ? '' : 's'}`;
            }

            if (hasPurchases) {
                if (messageEl) {
                    messageEl.textContent = details.status === 'archived'
                        ? 'Archived works are hidden from new sales. Existing buyers keep access in their library. Submit for review to request republication.'
                        : 'Archive to stop new sales. Existing buyers keep access to this work in their library.';
                }
                if (details.status !== 'archived' && actionButtons.archive) actionButtons.archive.style.display = 'inline-block';
            } else if (details.status === 'pending') {
                if (messageEl) messageEl.textContent = 'This work is waiting for review. It is not shown in the storefront until approved.';
            } else if (messageEl) {
                messageEl.textContent = isPublished
                    ? 'Unpublish to hide this work from the storefront, or permanently delete it. There are no completed purchases.'
                    : 'There are no completed purchases. You may submit this work for review again or permanently delete it.';
            }

            if (!hasPurchases && isPublished && actionButtons.unpublish) {
                actionButtons.unpublish.style.display = 'inline-block';
            }
            if (['unpublished', 'archived'].includes(details.status) && actionButtons.republish) {
                actionButtons.republish.style.display = 'inline-block';
            }
            if (!hasPurchases && actionButtons.delete) {
                actionButtons.delete.style.display = 'inline-block';
            }
        } catch (error) {
            activeWorkPurchaseCount = null;
            if (statusEl) statusEl.textContent = 'Work controls unavailable';
            if (messageEl) messageEl.textContent = error.message || 'Could not verify completed purchases.';
            console.error('Failed to load author work status:', error);
        }
    }

    async function runAuthorWorkAction(action, successMessage) {
        try {
            await manageAuthorWork(action);
            if (successMessage) alert(successMessage);
            const currentWork = (window.currentAuthorWorks || []).find(work => work.id === activeEditingWorkId) ||
                { id: activeEditingWorkId };
            await loadAuthorWorkLifecycle(currentWork);
        } catch (error) {
            alert(error.message || 'Could not update this work.');
            await loadAuthorWorkLifecycle({ id: activeEditingWorkId });
        }
    }

    document.getElementById('author-unpublish-work-btn')?.addEventListener('click', () => {
        runAuthorWorkAction('unpublish', 'This work is now unpublished and hidden from the storefront.');
    });
    document.getElementById('author-archive-work-btn')?.addEventListener('click', () => {
        runAuthorWorkAction(
            'archive',
            'This work is archived and unavailable for new purchases. Existing buyers retain library access.'
        );
    });
    document.getElementById('author-republish-work-btn')?.addEventListener('click', () => {
        if (confirm('Submit this work for review? It will remain off the storefront until it is approved.')) {
            runAuthorWorkAction('republish', 'Your work has been submitted for review.');
        }
    });

    const editWorkTitleInput = document.getElementById('edit-work-title');
    const editWorkCategoryInput = document.getElementById('edit-work-category');
    const editWorkDescriptionInput = document.getElementById('edit-work-description');
    const editWorkCoverUrlInput = document.getElementById('edit-work-cover-url');
    const editWorkCoverFileInput = document.getElementById('edit-work-cover-file');
    const editWorkCoverPreview = document.getElementById('edit-work-cover-preview');
    const editWorkAccessInput = document.getElementById('edit-work-access');
    const editWorkPriceInput = document.getElementById('edit-work-price');
    let editCoverPreviewObjectUrl = null;

    function updateEditCoverPreview(url) {
        if (!editWorkCoverPreview) return;
        if (url) {
            editWorkCoverPreview.src = url;
            editWorkCoverPreview.style.display = 'block';
        } else {
            editWorkCoverPreview.removeAttribute('src');
            editWorkCoverPreview.style.display = 'none';
        }
    }

    function updateEditPriceRequirement() {
        if (!editWorkAccessInput || !editWorkPriceInput) return;
        const isPaid = editWorkAccessInput.value === 'purchase';
        editWorkPriceInput.required = isPaid;
        editWorkPriceInput.disabled = !isPaid;
        if (!isPaid) editWorkPriceInput.value = '0';
    }

    editWorkCoverUrlInput?.addEventListener('input', () => {
        if (!editWorkCoverFileInput?.files?.length) {
            updateEditCoverPreview(editWorkCoverUrlInput.value.trim());
        }
    });
    editWorkCoverFileInput?.addEventListener('change', () => {
        if (editCoverPreviewObjectUrl) URL.revokeObjectURL(editCoverPreviewObjectUrl);
        editCoverPreviewObjectUrl = null;
        const file = editWorkCoverFileInput.files?.[0];
        if (file) {
            editCoverPreviewObjectUrl = URL.createObjectURL(file);
            updateEditCoverPreview(editCoverPreviewObjectUrl);
        } else {
            updateEditCoverPreview(editWorkCoverUrlInput?.value.trim() || '');
        }
    });
    editWorkAccessInput?.addEventListener('change', updateEditPriceRequirement);

    function generateEditedWorkSlug(title, work) {
        if (work.category === 'comic') {
            return title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        }
        if (work.source_file_path) {
            return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        }
        return getCorpusSlug(title);
    }

    async function refreshAuthorWorkList(updatedWork) {
        const activeSupabase = window.supabaseClient || supabaseClient;
        const { data: { session } } = await activeSupabase.auth.getSession();
        if (!session?.user?.id) return;

        const { data: works, error } = await activeSupabase
            .from('works')
            .select('*')
            .eq('author_id', session.user.id);
        if (error) {
            console.error('Could not refresh the author work list:', error);
            const currentList = window.currentAuthorWorks || currentAuthorWorks;
            const refreshed = currentList.map(work => work.id === updatedWork.id ? updatedWork : work);
            window.currentAuthorWorks = refreshed;
            currentAuthorWorks = refreshed;
            return;
        }

        window.currentAuthorWorks = works || [];
        currentAuthorWorks = window.currentAuthorWorks;
    }

    document.getElementById('save-work-metadata-btn')?.addEventListener('click', async event => {
        const saveButton = event.currentTarget;
        if (!activeEditingWork || !activeEditingWorkId) {
            alert('Select a work before editing its details.');
            return;
        }

        const title = editWorkTitleInput?.value.trim() || '';
        const category = editWorkCategoryInput?.value || '';
        const description = editWorkDescriptionInput?.value.trim() || '';
        const accessType = editWorkAccessInput?.value || '';
        const priceValue = editWorkPriceInput?.value.trim() || '';
        const isPaid = accessType === 'purchase';
        const price = isPaid ? Number(priceValue) : 0;

        if (!title) {
            alert('Enter a book title.');
            editWorkTitleInput?.focus();
            return;
        }
        if (!WORK_CATEGORY_VALUES.includes(category)) {
            alert('Choose a valid book category.');
            editWorkCategoryInput?.focus();
            return;
        }
        if (!['free', 'purchase'].includes(accessType)) {
            alert('Choose Free or Paid access.');
            editWorkAccessInput?.focus();
            return;
        }
        if (isPaid && (!Number.isFinite(price) || price <= 0)) {
            alert('Enter a valid price greater than ₦0 for a paid book.');
            editWorkPriceInput?.focus();
            return;
        }

        const changedTitle = title !== activeEditingWork.title;
        const slug = changedTitle
            ? generateEditedWorkSlug(title, activeEditingWork)
            : activeEditingWork.slug;
        const enteredCoverUrl = editWorkCoverUrlInput?.value.trim() || '';
        const selectedCoverFile = editWorkCoverFileInput?.files?.[0] || null;
        const coverUrlChanged = enteredCoverUrl !== (activeEditingWork.cover_url || '');

        if (!selectedCoverFile && coverUrlChanged && enteredCoverUrl) {
            let parsedCoverUrl;
            try {
                parsedCoverUrl = new URL(enteredCoverUrl);
            } catch {
                alert('Enter a valid cover image URL.');
                editWorkCoverUrlInput?.focus();
                return;
            }
            if (!['http:', 'https:'].includes(parsedCoverUrl.protocol)) {
                alert('Cover image URLs must start with http:// or https://.');
                editWorkCoverUrlInput?.focus();
                return;
            }
        }

        saveButton.disabled = true;
        saveButton.textContent = 'Saving…';
        let uploadedCoverPath = null;
        let workUpdateCommitted = false;
        const activeSupabase = window.supabaseClient || supabaseClient;
        try {
            const { data: { session } } = await activeSupabase.auth.getSession();
            if (!session?.user?.id) throw new Error('Your session expired. Please sign in again.');

            if (changedTitle) {
                await ensureWorkTitleAvailable(activeSupabase, title, slug, activeEditingWorkId);
            }

            let coverUrl = activeEditingWork.cover_url || '';
            if (selectedCoverFile) {
                const extension = selectedCoverFile.name.split('.').pop()?.toLowerCase() || 'img';
                const coverPath = `cover_${Date.now()}_${Math.random().toString(36).slice(2)}.${extension}`;
                const { error: coverUploadError } = await activeSupabase.storage
                    .from('covers')
                    .upload(coverPath, selectedCoverFile, {
                        contentType: selectedCoverFile.type || undefined,
                        upsert: false
                    });
                if (coverUploadError) throw coverUploadError;
                uploadedCoverPath = coverPath;
                coverUrl = activeSupabase.storage
                    .from('covers')
                    .getPublicUrl(coverPath).data.publicUrl;
            } else if (coverUrlChanged) {
                coverUrl = enteredCoverUrl;
            }

            const updatePayload = {
                title,
                slug,
                category,
                description,
                cover_url: coverUrl,
                access_type: accessType,
                price
            };
            const { data: updatedWork, error } = await activeSupabase
                .from('works')
                .update(updatePayload)
                .eq('id', activeEditingWorkId)
                .eq('author_id', session.user.id)
                .select('*')
                .single();
            if (error) throw error;

            workUpdateCommitted = true;
            activeEditingWork = updatedWork;
            await refreshAuthorWorkList(updatedWork);
            if (editWorkCoverFileInput) editWorkCoverFileInput.value = '';
            if (editCoverPreviewObjectUrl) URL.revokeObjectURL(editCoverPreviewObjectUrl);
            editCoverPreviewObjectUrl = null;
            if (editWorkCoverUrlInput) editWorkCoverUrlInput.value = updatedWork.cover_url || '';
            updateEditCoverPreview(updatedWork.cover_url || '');
            try {
                await openAuthorDashboard(updatedWork);
            } catch (refreshError) {
                console.error('Book details were saved, but the editor could not refresh:', refreshError);
            }
            alert('Book details saved successfully.');
        } catch (error) {
            if (uploadedCoverPath && !workUpdateCommitted) {
                try {
                    const { error: cleanupError } = await activeSupabase.storage
                        .from('covers')
                        .remove([uploadedCoverPath]);
                    if (cleanupError) console.error('Failed to remove unused uploaded cover:', cleanupError);
                } catch (cleanupError) {
                    console.error('Failed to remove unused uploaded cover:', cleanupError);
                }
            }
            console.error('Failed to save book details:', error);
            alert(getWorkSaveErrorMessage(error));
        } finally {
            saveButton.disabled = false;
            saveButton.textContent = 'Save Book Details';
        }
    });

    const deleteWorkModal = document.getElementById('author-delete-work-modal');
    const deleteWorkButton = document.getElementById('author-delete-work-btn');
    const cancelDeleteWorkButton = document.getElementById('cancel-author-delete-work-btn');
    const confirmDeleteWorkButton = document.getElementById('confirm-author-delete-work-btn');
    deleteWorkButton?.addEventListener('click', () => {
        if (activeWorkPurchaseCount !== 0 || !deleteWorkModal) return;
        deleteWorkModal.style.display = 'flex';
        confirmDeleteWorkButton?.focus();
    });
    cancelDeleteWorkButton?.addEventListener('click', () => {
        if (deleteWorkModal) deleteWorkModal.style.display = 'none';
    });
    deleteWorkModal?.addEventListener('click', event => {
        if (event.target === deleteWorkModal) deleteWorkModal.style.display = 'none';
    });
    confirmDeleteWorkButton?.addEventListener('click', async () => {
        if (activeWorkPurchaseCount !== 0 || !activeEditingWorkId) return;
        confirmDeleteWorkButton.disabled = true;
        confirmDeleteWorkButton.textContent = 'Deleting…';
        try {
            await manageAuthorWork('delete');
            if (deleteWorkModal) deleteWorkModal.style.display = 'none';
            document.getElementById('author-editor-modal')?.style.setProperty('display', 'none', 'important');
            window.currentAuthorWorks = (window.currentAuthorWorks || [])
                .filter(work => work.id !== activeEditingWorkId);
            currentAuthorWorks = window.currentAuthorWorks;
            activeEditingWork = null;
            activeEditingWorkId = null;
            window.activeEditingWorkId = null;
            alert('The work and its content have been permanently deleted.');
        } catch (error) {
            if (deleteWorkModal) deleteWorkModal.style.display = 'none';
            alert(error.message || 'Could not delete this work.');
            await loadAuthorWorkLifecycle({ id: activeEditingWorkId });
        } finally {
            confirmDeleteWorkButton.disabled = false;
            confirmDeleteWorkButton.textContent = 'Delete permanently';
        }
    });

    async function openAuthorDashboard(book) {
        if (!book || !book.id) return;

        activeEditingWorkId = book.id;
        activeEditingWork = book;
        window.activeEditingWorkId = book.id;

        const titleEl = document.getElementById('editorBookTitle');
        if (titleEl) {
            titleEl.textContent = `Editing: ${book.title || ''}`;
        }
        if (editWorkTitleInput) editWorkTitleInput.value = book.title || '';
        if (editWorkCategoryInput) editWorkCategoryInput.value = book.category || 'grammar';
        if (editWorkDescriptionInput) editWorkDescriptionInput.value = book.description || '';
        if (editWorkCoverFileInput) editWorkCoverFileInput.value = '';
        if (editCoverPreviewObjectUrl) URL.revokeObjectURL(editCoverPreviewObjectUrl);
        editCoverPreviewObjectUrl = null;
        if (editWorkCoverUrlInput) editWorkCoverUrlInput.value = book.cover_url || '';
        updateEditCoverPreview(book.cover_url || '');
        if (editWorkAccessInput) {
            editWorkAccessInput.value = book.access_type === 'purchase' ? 'purchase' : 'free';
        }
        if (editWorkPriceInput) {
            editWorkPriceInput.value = book.access_type === 'purchase' ? String(book.price ?? '') : '0';
        }
        updateEditPriceRequirement();

        const modal = document.getElementById('author-editor-modal');
        if (modal) {
            modal.style.setProperty('display', 'flex', 'important');
        }
        await loadAuthorWorkLifecycle(book);

        const isComic = book.category && book.category.toLowerCase() === 'comic';
        const chapterPanel = document.getElementById('chapter-editor-panel');
        const comicPanel = document.getElementById('comic-editor-panel');

        if (isComic) {
            chapterPanel?.style.setProperty('display', 'none', 'important');
            comicPanel?.style.setProperty('display', 'block', 'important');
            await loadComicPagesIntoEditor(book.id);
        } else {
            comicPanel?.style.setProperty('display', 'none', 'important');
            chapterPanel?.style.setProperty('display', 'flex', 'important');
            await loadChaptersIntoSidebar(book.id);
        }
    }
    window.openAuthorDashboard = openAuthorDashboard;

    const btnSaveChapter = document.getElementById('btnSaveChapter');
    if (btnSaveChapter) {
        btnSaveChapter.addEventListener('click', async () => {
            const activeSupabase = window.supabaseClient || supabaseClient;
            const chapterId = document.getElementById('editChapterId').value;
            const title = document.getElementById('editChapterTitleInput').value;
            const content = document.getElementById('editChapterContentInput').value;

            if (!chapterId) {
                alert('Please select a chapter from the sidebar to save.');
                return;
            }

            const { data, error } = await activeSupabase
                .from('chapters')
                .update({
                    title: title,
                    content: content,
                    updated_at: new Date()
                })
                .eq('id', chapterId)
                .select();

            if (error) {
                console.error('Error saving chapter:', error.message);
                alert('Failed to save chapter changes: ' + error.message);
            } else if (!data || data.length === 0) {
                console.error('Update blocked or zero rows affected. Check your Supabase RLS policies.');
                alert('Save failed: Database blocked the update. Check your RLS policies for the chapters table.');
            } else {
                alert('Chapter saved successfully!');
                if (activeEditingWorkId) {
                    await loadChaptersIntoSidebar(activeEditingWorkId);
                }
            }
        });
    }
    const btnAddChapter = document.getElementById('btnAddChapter');
    if (btnAddChapter) {
        btnAddChapter.addEventListener('click', async () => {
            console.log('btnAddChapter clicked:', {
                activeEditingWorkId,
                windowActive: window.activeEditingWorkId,
                windowCurrentWork: window.currentwork
            });

            if (!activeEditingWorkId) {
                activeEditingWorkId = window.activeEditingWorkId || window.currentwork?.id || null;
            }
            if (!activeEditingWorkId) {
                alert('No active book selected.');
                return;
            }

            const activeSupabase = window.supabaseClient || supabaseClient;

            const { data: existingChapters, error: fetchError } = await activeSupabase
                .from('chapters')
                .select('chapter_number')
                .eq('work_id', activeEditingWorkId);

            if (fetchError) {
                console.error('Error checking chapters count:', fetchError.message);
            }

            const nextChapterNum = (existingChapters ? existingChapters.length : 0) + 1;

            const { data: newChapter, error: insertError } = await activeSupabase
                .from('chapters')
                .insert([
                    {
                        work_id: activeEditingWorkId,
                        chapter_number: nextChapterNum,
                        title: `Chapter ${nextChapterNum}`,
                        content: ''
                    }
                ])
                .select()
                .single();

            if (insertError) {
                console.error('Error creating new chapter:', insertError.message);
                alert('Failed to create a new chapter.');
                return;
            }

            await loadChaptersIntoSidebar(activeEditingWorkId);

            if (newChapter) {
                document.getElementById('editChapterId').value = newChapter.id;
                document.getElementById('editChapterTitleInput').value = newChapter.title;
                document.getElementById('editChapterContentInput').value = '';
                document.getElementById('editChapterContentInput').focus();
            }
        });
    }

    const btnViewPurchases = document.getElementById('btnViewPurchases');
    if (btnViewPurchases) {
        btnViewPurchases.addEventListener('click', () => {
        });
    }

    const btnCancelSub = document.getElementById('btnCancelSub');
    if (btnCancelSub) {
        btnCancelSub.addEventListener('click', async () => {
            const confirmCancel = confirm("Are you sure you want to cancel your GleanWord subscription? You will lose premium access at the end of your billing cycle.");
            if (!confirmCancel) return;

            const activeSupabase = window.supabaseClient || supabaseClient;
            const { data: { session } } = await activeSupabase.auth.getSession();

            if (!session || !session.user) {
                alert('You must be logged in to manage your subscription.');
                return;
            }

            try {
                const { error } = await activeSupabase
                    .from('profiles')
                    .update({ is_subscribed: false })
                    .eq('id', session.user.id);

                if (error) throw error;

                alert('Your subscription has been successfully cancelled.');

                if (typeof loadProfileData === 'function') {
                    loadProfileData();
                }

            } catch (err) {
                console.error('Error cancelling subscription:', err.message);
                alert('Failed to cancel subscription. Please try again.');
            }
        });
    }
});

async function loadComicPagesIntoEditor(bookId) {
    const container = document.getElementById('comicPagesListContainer');
    if (!container) return;
    container.innerHTML = '<p style="opacity: 0.6;">Loading comic pages...</p>';

    const activeSupabase = window.supabaseClient || supabaseClient;
    const { data: pages, error } = await activeSupabase
        .from('comic_pages')
        .select('id, page_number, image_url, chapter_number')
        .eq('book_id', bookId)
        .order('page_number', { ascending: true });

    if (error) {
        console.error('Error loading comic pages:', error);
        container.innerHTML = '<p style="color: #e66;">Failed to load pages.</p>';
        return;
    }

    if (!pages || pages.length === 0) {
        container.innerHTML = '<p style="opacity: 0.6;">No pages uploaded yet.</p>';
        return;
    }

    container.innerHTML = '';
    pages.forEach((page) => {
        const card = document.createElement('div');
        card.style.cssText = 'border: 1px solid #333; border-radius: 8px; padding: 6px; text-align: center;';
        card.innerHTML = `
  <img src="${page.image_url}" alt="Page ${page.page_number}" style="width: 100%; height: 140px; object-fit: cover; border-radius: 4px;" />
  <div style="font-size: 12px; margin: 6px 0;">Page ${page.page_number}</div>
  <button
    type="button"
    class="delete-comic-page-btn"
    data-page-id="${page.id ?? ''}"
    data-page-number="${page.page_number}"
    style="font-size: 11px; cursor: pointer;"
  >
    Delete
  </button>
`;
        container.appendChild(card);
    });
}

document.getElementById('btnAddComicPages')?.addEventListener('click', async () => {
    const bookId = activeEditingWorkId || window.activeEditingWorkId;
    if (!bookId) return alert('No active book selected.');

    const fileInput = document.getElementById('editComicFileInput');
    if (!fileInput || !fileInput.files || fileInput.files.length === 0) {
        return alert('Select one or more comic pages first.');
    }

    const activeSupabase = window.supabaseClient || supabaseClient;

    // Find current max page_number for this book
    const { data: existing } = await activeSupabase
        .from('comic_pages')
        .select('page_number')
        .eq('book_id', bookId)
        .order('page_number', { ascending: false })
        .limit(1);

    let nextPageNum = (existing && existing.length > 0 ? existing[0].page_number : 0) + 1;

    const files = Array.from(fileInput.files).sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    );

    for (const file of files) {
        const uniquePath = `${bookId}/chap_1/page_${nextPageNum}_${Date.now()}`;
        const { error: uploadErr } = await activeSupabase.storage
            .from('comic-pages')
            .upload(uniquePath, file);

        if (uploadErr) {
            console.error(`Failed uploading page ${nextPageNum}:`, uploadErr);
            continue;
        }

        const { data: pubData } = activeSupabase.storage
            .from('comic-pages')
            .getPublicUrl(uniquePath);

        const { data: insertedPage, error: insertErr } = await activeSupabase
            .from('comic_pages')
            .insert({
                book_id: bookId,
                chapter_number: 1,
                page_number: nextPageNum,
                image_url: pubData.publicUrl,
                created_at: new Date().toISOString()
            })
            .select()
            .single();

        if (insertErr) {
            console.error('Insert error:', insertErr);
        }

        nextPageNum++;
    }

    fileInput.value = '';
    await loadComicPagesIntoEditor(bookId);
});

if (!window.__comicDeleteBound) {
    window.__comicDeleteBound = true;

    document.addEventListener('click', async (e) => {
        const btn = e.target.closest('.delete-comic-page-btn');
        if (!btn) return;

        e.preventDefault();
        e.stopPropagation();

        const bookId = activeEditingWorkId || window.activeEditingWorkId;
        const pageId = btn.dataset.pageId;
        const pageNumber = btn.dataset.pageNumber;

        if (!bookId || (!pageId && !pageNumber)) {
            alert('Missing page ID—cannot delete.');
            return;
        }

        btn.disabled = true;
        btn.textContent = 'Deleting...';

        const activeSupabase = window.supabaseClient || supabaseClient;

        let query = activeSupabase.from('comic_pages').delete();
        if (pageId) {
            query = query.eq('id', pageId);
        } else {
            query = query.eq('book_id', bookId).eq('page_number', Number(pageNumber));
        }

        const { data: deletedRows, error } = await query.select();

        if (error) {
            console.error('Supabase delete error:', error);
            alert('Failed to delete page: ' + error.message);
            btn.disabled = false;
            btn.textContent = 'Delete';
            return;
        }

        if (!deletedRows || deletedRows.length === 0) {
            console.warn('Delete returned 0 rows—check Supabase RLS DELETE policy on comic_pages.');
            alert('Delete blocked by database policy (0 rows removed).');
            btn.disabled = false;
            btn.textContent = 'Delete';
            return;
        }

        await loadComicPagesIntoEditor(bookId);
    });
}

const projectModal = document.getElementById('projectHelpModal');
const openProjectBtn = document.getElementById('openProjectModalBtn');
const closeProjectBtn = document.getElementById('closeProjectModalBtn');

if (openProjectBtn && projectModal) {
    openProjectBtn.addEventListener('click', () => {
        projectModal.style.display = 'flex';
    });
}

if (closeProjectBtn && projectModal) {
    closeProjectBtn.addEventListener('click', () => {
        projectModal.style.display = 'none';
    });
}

if (projectModal) {
    projectModal.addEventListener('click', (e) => {
        if (e.target === projectModal) {
            projectModal.style.display = 'none';
        }
    });
}

function renderBookSelectionModal(works) {
    const container = document.getElementById('book-selection-container');
    if (!container) {
        console.error("Element with id 'book-selection-container' not found in HTML.");
        return;
    }

    container.innerHTML = `
    <h3>Select a book to edit:</h3>
    <div class="book-picker-list">
      ${works.map(work => `
        <button class="book-select-item" type="button" onclick="selectBookToEdit('${work.id}')">
          <strong>${work.title}</strong>
          <span class="muted-text">(${work.category || 'General'})</span>
        </button>
      `).join('')}
    </div>
  `;

    const modal = document.getElementById('book-selection-modal');
    if (modal) modal.style.display = 'flex';
}

window.selectBookToEdit = function (workId) {
    const selectedWork = window.currentAuthorWorks.find(w => String(w.id) === String(workId));

    const modal = document.getElementById('book-selection-modal');
    if (modal) modal.style.display = 'none';

    if (selectedWork) {
        openAuthorDashboard(selectedWork);
    } else {
        console.error("Could not find matching work for ID:", workId);
    }
};

document.addEventListener('DOMContentLoaded', () => {
    const btnViewPurchases = document.getElementById('btnViewPurchases');
    const purchasedModal = document.getElementById('purchased-books-modal');
    const closePurchasedModalBtn = document.getElementById('close-purchased-modal-btn');
    const purchasedBooksList = document.getElementById('purchased-books-list');

    if (btnViewPurchases) {
        btnViewPurchases.addEventListener('click', async () => {
            if (purchasedModal) purchasedModal.style.display = 'flex';
            await loadPurchasedBooks();
        });
    }

    if (closePurchasedModalBtn) {
        closePurchasedModalBtn.addEventListener('click', () => {
            if (purchasedModal) purchasedModal.style.display = 'none';
        });
    }

    async function loadPurchasedBooks() {
        const activeSupabase = window.supabaseClient || supabaseClient;
        const { data: { session } } = await activeSupabase.auth.getSession();

        if (!session) {
            purchasedBooksList.innerHTML = '<p style="opacity: 0.7; text-align: center;">Please log in to view purchases.</p>';
            return;
        }

        purchasedBooksList.innerHTML = '<p style="opacity: 0.7; text-align: center;">Loading your purchases...</p>';

        try {
            const { data, error } = await activeSupabase
                .from('user_purchases')
                .select('*, works(*)')
                .eq('user_id', session.user.id);

            if (error) throw error;

            if (!data || data.length === 0) {
                purchasedBooksList.innerHTML = '<p style="opacity: 0.7; text-align: center;">You have not purchased any books yet.</p>';
                return;
            }

            purchasedBooksList.innerHTML = '';
            data.forEach(purchase => {
                const work = purchase.works || {};
                const title = work.title || purchase.book_title || 'Untitled Book';
                const author = work.author_name || work.author || 'GleanWord Author';

                const itemEl = document.createElement('div');
                itemEl.style.cssText = 'padding: 12px; background: rgba(255,255,255,0.04); cursor: pointer; border-radius: 6px; margin-bottom: 8px; transition: background 0.2s;';
                itemEl.setAttribute('data-book-id', work.id);

                itemEl.innerHTML = `
                 <h4 style="margin: 0 0 4px 0; font-size: 1rem;">${title}</h4>
                    <p style="margin: 0; font-size: 0.85rem; opacity: 0.7;">Author: ${author}</p>
                        `;

                itemEl.onclick = () => {
                    if (typeof openReaderForWork === 'function') {
                        openReaderForWork(work);
                    } else {
                        console.error('openReaderForWork is not defined.');
                    }
                };

                purchasedBooksList.appendChild(itemEl);
            });

        } catch (err) {
            console.error('Error loading purchased books:', err.message);
            purchasedBooksList.innerHTML = '<p style="color: #ff6b6b; text-align: center;">Failed to load purchased books.</p>';
        }
    }
});

document.addEventListener('click', (e) => {
    const bookCard = e.target.closest('.purchased-book-item, .profile-book-card, [data-book-id]');

    if (bookCard) {
        const workId = bookCard.getAttribute('data-book-id') || bookCard.dataset.bookId;
        if (workId) {
            openBookReader(workId);
        }
    }
});

async function openBookReader(workId) {
    const activeSupabase = window.supabaseClient || supabaseClient;

    const { data: work, error: workError } = await activeSupabase
        .from('works')
        .select('*')
        .eq('id', workId)
        .single();

    const { data: chapters, error: chaptersError } = await activeSupabase
        .from('chapters')
        .select('*')
        .eq('work_id', workId)
        .order('chapter_number', { ascending: true });

    if (workError || chaptersError) {
        console.error('Error opening book:', workError?.message || chaptersError?.message);
        alert('Could not open this book. Please try again.');
        return;
    }

    if (typeof showReaderModal === 'function') {
        window.currentwork = work;
        showReaderModal(work, chapters);
    }

}

document.addEventListener('click', async (e) => {
    const profileCard = e.target.closest('.profile-book-card, [data-book-id]');

    if (profileCard) {
        const workId = profileCard.dataset.bookId || profileCard.getAttribute('data-book-id');
        if (!workId) return;

        const activeSupabase = window.supabaseClient || supabaseClient;

        const { data: work, error } = await activeSupabase
            .from('works')
            .select('*')
            .eq('id', workId)
            .single();

        if (error || !work) {
            console.error('Error fetching book for reader:', error?.message);
            alert('Could not open this book from your profile.');
            return;
        }

        if (typeof openReaderForWork === 'function') {
            window.currentwork = work;
            openReaderForWork(work);
        } else {
            console.error('openReaderForWork function is not defined.');
        }
    }
});

async function loadChaptersIntoSidebar(workId) {
    const activeSupabase = window.supabaseClient || supabaseClient;
    const container = document.getElementById('chaptersListContainer');
    container.innerHTML = '<p style="font-size: 0.85rem; opacity: 0.5;">Loading chapters...</p>';

    const { data: chapters, error } = await activeSupabase
        .from('chapters')
        .select('*')
        .eq('work_id', workId)
        .order('chapter_number', { ascending: true });

    if (error) {
        console.error('Error fetching chapters:', error.message);
        container.innerHTML = '<p style="font-size: 0.85rem; color: #ef4444;">Failed to load chapters.</p>';
        return;
    }

    container.innerHTML = '';

    if (!chapters || chapters.length === 0) {
        container.innerHTML = '<p style="font-size: 0.85rem; opacity: 0.5;">No chapters yet. Click below to add one!</p>';
        return;
    }

    chapters.forEach((ch, index) => {
        const btn = document.createElement('button');
        btn.textContent = ch.title || `Chapter ${ch.chapter_number || index + 1}`;
        btn.style.cssText = `
            text-align: left; background: rgba(255,255,255,0.03); border: 1px solid var(--border-color, #333);
            color: inherit; padding: 10px; border-radius: 6px; cursor: pointer; font-size: 0.85rem; transition: background 0.2s;
        `;

        btn.addEventListener('click', () => {
            document.getElementById('editChapterId').value = ch.id;
            document.getElementById('editChapterTitleInput').value = ch.title || '';
            document.getElementById('editChapterContentInput').value = ch.content || '';
        });

        container.appendChild(btn);
    });

    if (chapters.length > 0) {
        document.getElementById('editChapterId').value = chapters[0].id;
        document.getElementById('editChapterTitleInput').value = chapters[0].title || '';
        document.getElementById('editChapterContentInput').value = chapters[0].content || '';
    }
}

function getCurrentReaderPageNumber() {
    const body = document.getElementById('reader-body');
    if (!body) return 1;
    if (currentReaderIsComic) {
        const surfacePage = Number(activeComicZoomSurface()?.dataset.comicPageNumber);
        if (surfacePage > 0) return surfacePage;
        try {
            return Math.max(1, Number(localStorage.getItem(`r2-comic-last-page:${currentReaderWork?.id}`)) || 1);
        } catch (error) {
            console.warn('Could not read the current comic page for bookmarking:', error);
            return 1;
        }
    }
    if (currentReadingLayout === 'horizontal') return nonComicHorizontalPageIndex + 1;
    return Math.max(1, Math.floor(body.scrollTop / Math.max(1, body.clientHeight)) + 1);
}

function toggleBookmark(workId, title, category, chapterIndex = 0, pageNumber = 1) {
    let savedList = JSON.parse(localStorage.getItem('gleanword_reading_list') || '[]');

    const existingIndex = savedList.findIndex(item => item.id === workId);
    const targetChapterIdx = Math.max(0, Number(chapterIndex) || 0);
    const targetPageNumber = Math.max(1, Number(pageNumber) || 1);

    if (existingIndex > -1) {
        savedList[existingIndex].chapterIndex = targetChapterIdx;
        savedList[existingIndex].pageNumber = targetPageNumber;
        savedList[existingIndex].title = title;
        savedList[existingIndex].category = category;
        savedList[existingIndex].addedAt = new Date().toISOString();
        alert(`Reading list updated for "${title}"! 🔖`);
    } else {
        savedList.push({
            id: workId,
            title: title,
            category: category,
            chapterIndex: targetChapterIdx,
            pageNumber: targetPageNumber,
            addedAt: new Date().toISOString()
        });
        alert(`Saved "${title}" to your Reading List! 📚`);
    }

    localStorage.setItem('gleanword_reading_list', JSON.stringify(savedList));
}

let currentFontFamily = localStorage.getItem('gleanword_font_family') || 'sans-serif';
let currentLineHeight = localStorage.getItem('gleanword_line_height') || '1.6';

function applyReaderPreferences() {
    const readerBody = document.getElementById('reader-body');
    if (readerBody) {
        readerBody.style.fontFamily = currentFontFamily;
        readerBody.style.lineHeight = currentLineHeight;
        readerBody.style.fontSize = `${currentFontSize}px`;
        readerBody.querySelectorAll('p, span, div, blockquote').forEach(element => {
            element.style.fontSize = `${currentFontSize}px`;
        });
    }
}

function showReaderPreferencesModal() {
    const modalHtml = `
    <div id="preferences-modal" style="position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; z-index:1000005; padding:20px;">
      <div style="background:#1e1e2e; color:#fff; padding:24px; border-radius:16px; max-width:400px; width:100%; box-shadow:0 10px 30px rgba(0,0,0,0.5); border:1px solid #333;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid #333; padding-bottom:10px;">
          <h3 style="margin:0; font-size:18px;">⚙️ Reader Preferences</h3>
          <button onclick="document.getElementById('preferences-modal').remove()" style="background:transparent; border:none; color:#fff; font-size:18px; cursor:pointer;">✕</button>
        </div>

        <fieldset id="pref-reading-layout-group" style="margin:0 0 20px; padding:12px; border:1px solid #444; border-radius:8px;" ${currentReaderIsComic ? 'hidden disabled' : ''}>
          <legend style="padding:0 6px; color:#aaa; font-size:14px;">Reading Layout</legend>
          <label style="display:flex; align-items:center; gap:8px; margin:6px 0; cursor:pointer;">
            <input type="radio" name="pref-reading-layout" value="horizontal" ${currentReadingLayout === 'horizontal' ? 'checked' : ''} />
            Horizontal (Page Flip)
          </label>
          <label style="display:flex; align-items:center; gap:8px; margin:6px 0; cursor:pointer;">
            <input type="radio" name="pref-reading-layout" value="vertical" ${currentReadingLayout === 'vertical' ? 'checked' : ''} />
            Vertical (Scroll)
          </label>
        </fieldset>

        <!-- Font Size Controls -->
        <div style="margin-bottom:20px;">
          <label style="display:block; font-size:14px; margin-bottom:8px; color:#aaa;">Font Size</label>
          <div style="display:flex; align-items:center; gap:12px;">
            <button id="pref-font-dec" style="background:#2a2a3c; border:1px solid #444; color:#fff; padding:8px 16px; border-radius:8px; cursor:pointer; font-size:16px;">A-</button>
            <span id="pref-font-size-label" style="font-weight:bold; font-size:16px;">${currentFontSize}px</span>
            <button id="pref-font-inc" style="background:#2a2a3c; border:1px solid #444; color:#fff; padding:8px 16px; border-radius:8px; cursor:pointer; font-size:16px;">A+</button>
          </div>
        </div>

        <!-- Font Family Selection -->
        <div style="margin-bottom:20px;">
          <label style="display:block; font-size:14px; margin-bottom:8px; color:#aaa;">Font Style</label>
          <select id="pref-font-family" style="width:100%; background:#2a2a3c; border:1px solid #444; color:#fff; padding:10px; border-radius:8px; font-size:14px; outline:none;">
            <option value="sans-serif" ${currentFontFamily === 'sans-serif' ? 'selected' : ''}>Sans-Serif (Modern)</option>
            <option value="Georgia, serif" ${currentFontFamily === 'Georgia, serif' ? 'selected' : ''}>Serif (Bookish)</option>
            <option value="monospace" ${currentFontFamily === 'monospace' ? 'selected' : ''}>Monospace (Code/Typewriter)</option>
          </select>
        </div>

        <!-- Line Height Selection -->
        <div style="margin-bottom:20px;">
          <label style="display:block; font-size:14px; margin-bottom:8px; color:#aaa;">Line Spacing</label>
          <select id="pref-line-height" style="width:100%; background:#2a2a3c; border:1px solid #444; color:#fff; padding:10px; border-radius:8px; font-size:14px; outline:none;">
            <option value="1.4" ${currentLineHeight === '1.4' ? 'selected' : ''}>Compact</option>
            <option value="1.6" ${currentLineHeight === '1.6' ? 'selected' : ''}>Normal</option>
            <option value="1.9" ${currentLineHeight === '1.9' ? 'selected' : ''}>Relaxed</option>
          </select>
        </div>

        <button onclick="document.getElementById('preferences-modal').remove()" style="width:100%; background:#4f46e5; border:none; color:#fff; padding:12px; border-radius:8px; font-weight:bold; cursor:pointer; font-size:14px; margin-top:10px;">Done</button>
      </div>
    </div>
  `;

    const existing = document.getElementById('preferences-modal');
    if (existing) existing.remove();

    document.body.insertAdjacentHTML('beforeend', modalHtml);

    document.getElementById('pref-font-dec').addEventListener('click', () => {
        changeReaderFontSize(-2);
        document.getElementById('pref-font-size-label').textContent = `${currentFontSize}px`;
    });

    document.getElementById('pref-font-inc').addEventListener('click', () => {
        changeReaderFontSize(2);
        document.getElementById('pref-font-size-label').textContent = `${currentFontSize}px`;
    });

    document.getElementById('pref-font-family').addEventListener('change', (e) => {
        currentFontFamily = e.target.value;
        localStorage.setItem('gleanword_font_family', currentFontFamily);
        applyReaderPreferences();
        reflowNonComicReader();
    });

    document.getElementById('pref-line-height').addEventListener('change', (e) => {
        currentLineHeight = e.target.value;
        localStorage.setItem('gleanword_line_height', currentLineHeight);
        applyReaderPreferences();
        reflowNonComicReader();
    });

    document.querySelectorAll('input[name="pref-reading-layout"]').forEach(input => {
        input.addEventListener('change', event => {
            if (currentReaderIsComic || !event.target.checked) return;
            setNonComicReadingLayout(event.target.value);
        });
    });
}

const readerPrefBtn = document.getElementById('drawer-reader-preferences-btn');
if (readerPrefBtn) {
    readerPrefBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (typeof closeDrawer === 'function') closeDrawer();
        showReaderPreferencesModal();
    });
}

document.getElementById('reader-preferences-btn')?.addEventListener('click', showReaderPreferencesModal);
document.getElementById('fullscreen-preferences-btn')?.addEventListener('click', showReaderPreferencesModal);

applyReaderPreferences();

function showHelpSupportModal() {
    const modalHtml = `
    <div id="help-modal" style="position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; z-index:9999; padding:20px;">
      <div style="background:#1e1e2e; color:#fff; padding:24px; border-radius:16px; max-width:450px; width:100%; max-height:85vh; overflow-y:auto; box-shadow:0 10px 30px rgba(0,0,0,0.5); border:1px solid #333;">
        
        <!-- Header -->
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid #333; padding-bottom:10px;">
          <h3 style="margin:0; font-size:18px;">❓ Help & Support</h3>
          <button onclick="document.getElementById('help-modal').remove()" style="background:transparent; border:none; color:#fff; font-size:18px; cursor:pointer;">✕</button>
        </div>

        <!-- FAQ Section -->
        <div style="font-size:14px; color:#ddd; display:flex; flex-direction:column; gap:16px;">
          <div>
            <strong style="color:#fff; display:block; margin-bottom:4px;">❤️ How do I save a story?</strong>
            <p style="margin:0; color:#aaa; font-size:13px;">You have two ways to save: click the <strong style="color:#ddd;">Save</strong> icon on any book card or details page to add it to your <strong style="color:#ddd;">Saved Books</strong> list to read or buy later, or click the <strong style="color:#ddd;">Bookmark</strong> icon while reading a chapter to save your exact spot to your <strong style="color:#ddd;">Reading List</strong> and pick up right where you left off.</p>
          </div>

          <div>
            <strong style="color:#fff; display:block; margin-bottom:4px;">💳 How does the subscription work?</strong>
            <p style="margin:0; color:#aaa; font-size:13px;">Subscribing gives you instant, unlimited access to premium chapters via secure Paystack processing.</p>
          </div>

          <div>
            <strong style="color:#fff; display:block; margin-bottom:4px;">⚙️ Can I change font styles or sizes?</strong>
            <p style="margin:0; color:#aaa; font-size:13px;">Yes! Open the <strong>Reader Preferences</strong> menu from the sidebar to customize your font style, text size, and line spacing.</p>
          </div>

          <div>
            <strong style="color:#fff; display:block; margin-bottom:4px;">📚 Where can I find my purchased books?</strong>
             <p style="margin:0; color:#aaa; font-size:13px;">Open the side navigation bar, select <strong style="color:#ddd;">Profile &amp; Settings</strong>, and scroll down to <strong style="color:#ddd;">View My Purchased Books</strong>. Every book you've bought stays safely saved there—even if an author archives or unpublishes a title and it no longer appears on the main feed, you will still have permanent access to it in your purchased library.</p>
          </div>

          <div>

         <div style="background:#2a2a3c; padding:12px; border-radius:8px; margin-top:8px;">
            <strong style="color:#fff; display:block; margin-bottom:4px;">Need further assistance?</strong>
            <p style="margin:0; color:#aaa; font-size:13px;">
              If you encounter any bugs or payment issues, reach out to support at
              <a href="mailto:hello@gleanword.com" style="color:#6366f1; font-weight:bold; text-decoration:underline;">hello@gleanword.com</a>.
             </p>
        </div>
        </div>

        <!-- Close Button -->
        <button onclick="document.getElementById('help-modal').remove()" style="width:100%; background:#4f46e5; border:none; color:#fff; padding:12px; border-radius:8px; font-weight:bold; cursor:pointer; font-size:14px; margin-top:20px;">Got It</button>
      </div>
    </div>
  `;

    const existing = document.getElementById('help-modal');
    if (existing) existing.remove();

    document.body.insertAdjacentHTML('beforeend', modalHtml);
}

const helpSupportBtn = document.getElementById('drawer-help-support-btn');
if (helpSupportBtn) {
    helpSupportBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (typeof closeDrawer === 'function') closeDrawer();
        showHelpSupportModal();
    });
}

async function fetchResearchGuides() {
    const researchGrid = document.getElementById('researchGrid');
    if (!researchGrid) return;

    researchGrid.innerHTML = '<p class="loading-text">Loading academic guides...</p>';

    const { data: guides, error } = await supabaseClient
        .from('research_guides')
        .select('*')
        .order('created_at', { ascending: false });

    if (error) {
        console.error('Error fetching research guides:', error.message);
        researchGrid.innerHTML = '<p class="error-text">Could not load research guides right now.</p>';
        return;
    }

    if (!guides || guides.length === 0) {
        researchGrid.innerHTML = '<p class="empty-text">No research guides available yet. Check back soon!</p>';
        return;
    }
    researchGrid.innerHTML = '';
    guides.forEach(guide => {
        const card = document.createElement('div');
        card.className = 'research-card';
        card.innerHTML = `
            <div class="card-badge">${guide.category}</div>
            <h3>${guide.title}</h3>
            <p class="topic-match"><strong>Target Topic:</strong> ${guide.target_topic_match || 'General Research'}</p>
            <p class="preview-snippet">${guide.preview_content.substring(0, 120)}...</p>
            <button class="read-guide-btn" data-id="${guide.id}">Read Guide</button>
        `;

        card.querySelector('.read-guide-btn').addEventListener('click', () => {
            openResearchReader(guide);
        });

        researchGrid.appendChild(card);
    });
}

function openResearchReader(guide) {
    const readerContainer = document.getElementById('readerView');
    if (!readerContainer) return;

    const isSubscribed = window.currentUserSubscribed || false;

    let contentToDisplay = '';

    if (guide.is_premium && !isSubscribed) {
        contentToDisplay = `
            <div class="research-reader-content">
                <span class="category-tag">${guide.category}</span>
                <h2>${guide.title}</h2>
                <div class="free-section">
                    <h3>Introduction & Overview (Free Preview)</h3>
                    <p>${guide.preview_content}</p>
                </div>
                <div class="paywall-overlay">
                    <div class="paywall-box">
                        <h3>🔒 Unlock Full Methodology & Sample Analysis</h3>
                        <p>To access the complete step-by-step breakdown, data collection framework, and sample chapter drafts for this topic, unlock full access.</p>
                        <button id="paystackTriggerBtn" class="subscribe-btn">Subscribe via Paystack</button>
                    </div>
                </div>
            </div>
        `;
    } else {
        contentToDisplay = `
            <div class="research-reader-content">
                <span class="category-tag">${guide.category}</span>
                <h2>${guide.title}</h2>
                <div class="full-section">
                    <h3>Overview</h3>
                    <p>${guide.preview_content}</p>
                    <hr />
                    <h3>Full Methodology & Analysis</h3>
                    <div class="full-text-body">${guide.full_content}</div>
                </div>
            </div>
        `;
    }

    readerContainer.innerHTML = contentToDisplay;
}

document.addEventListener('DOMContentLoaded', () => {
    fetchResearchGuides();
});

function triggerIndividualPurchase(work) {
    if (!work?.id) {
        alert('This book could not be identified for checkout.');
        return;
    }
    return beginCheckoutAction({ type: 'book', workId: work.id });
}

async function submitBankDetails(userId, userEmail, payoutRegion, payoutDetails) {
    try {
        const activeSupabase = window.supabaseClient || supabaseClient;
        const { data: { session } } = await activeSupabase.auth.getSession();
        if (!session?.access_token) {
            throw new Error('Your session has expired. Please sign in again.');
        }

        const isInternational = payoutRegion === 'international';
        const response = await fetch(
            `${BACKEND_API_BASE_URL}/${isInternational ? 'register-international-payout' : 'create-subaccount'}`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${session.access_token}`,
                },
                body: JSON.stringify(isInternational ? {
                    userId,
                    ...payoutDetails
                } : {
                    userId,
                    userEmail,
                    businessName: payoutDetails.businessName || userEmail,
                    settlementBank: payoutDetails.settlementBank,
                    bankName: payoutDetails.bankName,
                    accountNumber: payoutDetails.accountNumber
                }),
            });

        await readBackendApiResponse(response, 'Payout account registration');

        alert('Payout account linked successfully!');
        closeBankOnboardingModal();

        openBookUploadModal();

    } catch (err) {
        console.error('Bank submission error:', err);
        alert(err.message || 'An error occurred while linking your bank account.');
    }
}

let pendingBankUserId = null;
let pendingBankUserEmail = null;
let bankBackdropPointerId = null;

export function openBankOnboardingModal(userId, userEmail) {
    pendingBankUserId = userId;
    pendingBankUserEmail = userEmail;

    const bankModal = document.getElementById('bank-onboarding-modal');
    if (bankModal) {
        bankModal.style.display = 'flex';
    }
}

export function closeBankOnboardingModal() {
    pendingBankUserId = null;
    pendingBankUserEmail = null;
    bankBackdropPointerId = null;

    const bankModal = document.getElementById('bank-onboarding-modal');
    if (bankModal) {
        bankModal.style.display = 'none';
    }
}

export function openBookUploadModal() {
    const bookModal = document.getElementById('book-upload-modal');
    if (bookModal) {
        bookModal.style.display = 'flex';
    }
}

document.getElementById('close-bank-modal-btn')?.addEventListener('click', () => {
    closeBankOnboardingModal();
});

document.getElementById('close-bank-modal-x')?.addEventListener('click', closeBankOnboardingModal);

const bankOnboardingModal = document.getElementById('bank-onboarding-modal');
bankOnboardingModal?.addEventListener('pointerdown', event => {
    bankBackdropPointerId = event.isPrimary && event.button === 0 && event.target === bankOnboardingModal
        ? event.pointerId
        : null;
});
bankOnboardingModal?.addEventListener('pointerup', event => {
    const shouldClose = bankBackdropPointerId === event.pointerId && event.target === bankOnboardingModal;
    bankBackdropPointerId = null;
    if (shouldClose) closeBankOnboardingModal();
});
bankOnboardingModal?.addEventListener('pointercancel', () => {
    bankBackdropPointerId = null;
});

document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && bankOnboardingModal && bankOnboardingModal.style.display !== 'none') {
        event.preventDefault();
        closeBankOnboardingModal();
    }
});

function updatePayoutRegionFields() {
    const regionInput = document.getElementById('payout-region-input');
    const nigeriaFields = document.getElementById('nigeria-bank-fields');
    const internationalFields = document.getElementById('international-bank-fields');
    const nigeriaInputs = nigeriaFields?.querySelectorAll('input, select');
    const internationalInputs = internationalFields?.querySelectorAll('input, select');
    const isInternational = regionInput?.value === 'international';

    if (nigeriaFields) nigeriaFields.style.display = isInternational ? 'none' : 'block';
    if (internationalFields) internationalFields.style.display = isInternational ? 'block' : 'none';
    nigeriaInputs?.forEach(input => { input.disabled = isInternational; });
    internationalInputs?.forEach(input => { input.disabled = !isInternational; });
    updateInternationalCurrencyFields();
}

const internationalCurrencyRequirements = {
    USD: { country: 'US', bankName: true, bankCode: false, routing: 'required', swift: true, address: true },
    GBP: { country: 'GB', bankName: true, bankCode: false, routing: 'optional', swift: true, address: true },
    EUR: { country: '', bankName: true, bankCode: false, routing: 'optional', swift: true, address: true },
    GHS: { country: 'GH', bankName: false, bankCode: true, routing: 'hidden', swift: false, address: false, branch: true },
    KES: { country: 'KE', bankName: false, bankCode: true, routing: 'hidden', swift: false, address: false },
    ZAR: { country: 'ZA', bankName: false, bankCode: true, routing: 'hidden', swift: false, address: false },
    UGX: { country: 'UG', bankName: false, bankCode: true, routing: 'hidden', swift: false, address: false, branch: true },
    TZS: { country: 'TZ', bankName: false, bankCode: true, routing: 'hidden', swift: false, address: false, branch: true },
    RWF: { country: 'RW', bankName: false, bankCode: true, routing: 'hidden', swift: false, address: false, branch: true },
    XAF: { country: '', bankName: false, bankCode: true, routing: 'hidden', swift: false, address: false, branch: true },
    XOF: { country: '', bankName: false, bankCode: true, routing: 'hidden', swift: false, address: false, branch: true }
};

let beneficiaryCountryWasSuggested = true;

function configureInternationalField(inputId, groupId, visible, required) {
    const input = document.getElementById(inputId);
    const group = document.getElementById(groupId);
    const isInternational = document.getElementById('payout-region-input')?.value === 'international';

    if (group) group.style.display = visible ? 'block' : 'none';
    if (input) {
        input.disabled = !isInternational || !visible;
        input.required = isInternational && visible && required;
        if (!visible) input.value = '';
    }
}

function updateInternationalCurrencyFields() {
    const currency = document.getElementById('payout-currency-input')?.value;
    const requirements = internationalCurrencyRequirements[currency];
    const isInternational = document.getElementById('payout-region-input')?.value === 'international';
    const currencyInput = document.getElementById('payout-currency-input');
    const beneficiaryNameInput = document.getElementById('international-account-holder-input');
    const accountNumberInput = document.getElementById('international-account-number-input');
    const accountNumberLabel = document.getElementById('international-account-number-label');
    const accountBankInput = document.getElementById('international-account-bank-input');
    const accountBankLabel = document.getElementById('international-account-bank-label');
    const routingInput = document.getElementById('international-routing-number-input');
    const routingLabel = document.getElementById('international-routing-number-label');
    const swiftInput = document.getElementById('international-swift-code-input');
    const beneficiaryCountryInput = document.getElementById('international-beneficiary-country-input');
    const suggestedCountry = requirements?.country || '';
    const accountLabel = currency === 'GBP' || currency === 'EUR'
        ? 'IBAN'
        : requirements?.bankCode
            ? 'Account / Mobile Number'
            : 'Account Number';

    if (currencyInput) currencyInput.disabled = !isInternational;
    if (beneficiaryNameInput) {
        beneficiaryNameInput.disabled = !isInternational;
        beneficiaryNameInput.required = isInternational;
    }
    if (accountNumberInput) {
        accountNumberInput.disabled = !isInternational;
        accountNumberInput.required = isInternational;
        accountNumberInput.placeholder = accountLabel === 'IBAN'
            ? 'IBAN'
            : accountLabel === 'Account / Mobile Number'
                ? 'Account or mobile number'
                : 'Account number';
    }
    if (accountNumberLabel) {
        accountNumberLabel.textContent = accountLabel;
    }

    configureInternationalField(
        'international-bank-name-input',
        'international-bank-name-group',
        Boolean(requirements),
        Boolean(requirements?.bankName)
    );
    configureInternationalField(
        'international-account-bank-input',
        'international-account-bank-group',
        Boolean(requirements),
        Boolean(requirements?.bankCode)
    );
    configureInternationalField(
        'international-routing-number-input',
        'international-routing-number-group',
        Boolean(requirements && requirements.routing !== 'hidden'),
        requirements?.routing === 'required'
    );
    configureInternationalField(
        'international-swift-code-input',
        'international-swift-code-group',
        Boolean(requirements && (requirements.swift || requirements.routing !== 'hidden')),
        false
    );
    configureInternationalField(
        'international-destination-branch-input',
        'international-destination-branch-group',
        Boolean(requirements?.branch),
        Boolean(requirements?.branch)
    );
    configureInternationalField(
        'international-beneficiary-address-input',
        'international-beneficiary-address-group',
        Boolean(requirements?.address),
        false
    );
    configureInternationalField(
        'international-beneficiary-country-input',
        'international-beneficiary-country-group',
        Boolean(requirements),
        Boolean(requirements)
    );

    if (routingInput) {
        if (currency === 'USD') {
            routingInput.maxLength = 9;
            routingInput.pattern = '[0-9]{9}';
            routingInput.placeholder = '9-digit US routing number';
            if (routingLabel) routingLabel.textContent = '9-Digit Routing Number';
        } else {
            routingInput.removeAttribute('maxlength');
            routingInput.removeAttribute('pattern');
            routingInput.placeholder = 'Sort code / routing number (if applicable)';
            if (routingLabel) routingLabel.textContent = 'Sort Code / Routing Number (if applicable)';
        }
    }

    if (swiftInput) {
        swiftInput.pattern = '[A-Za-z0-9]{8}([A-Za-z0-9]{3})?';
        swiftInput.maxLength = 11;
        swiftInput.placeholder = '8 or 11 character SWIFT/BIC';
    }

    if (beneficiaryCountryInput) {
        if (!beneficiaryCountryInput.value || beneficiaryCountryWasSuggested) {
            beneficiaryCountryInput.value = suggestedCountry;
            beneficiaryCountryWasSuggested = true;
        }
        beneficiaryCountryInput.placeholder = suggestedCountry || 'e.g. DE';
    }

    if (accountBankInput) {
        accountBankInput.placeholder = requirements?.bankCode
            ? 'Flutterwave bank code'
            : 'Bank code (if available)';
    }
    if (accountBankLabel) {
        accountBankLabel.textContent = requirements?.bankCode
            ? 'Bank Code (Flutterwave account_bank)'
            : 'Bank Code (if required by your bank)';
    }
}

document.getElementById('payout-region-input')?.addEventListener('change', updatePayoutRegionFields);
document.getElementById('payout-currency-input')?.addEventListener('change', updateInternationalCurrencyFields);
document.getElementById('international-beneficiary-country-input')?.addEventListener('input', event => {
    event.target.value = event.target.value.toUpperCase();
    beneficiaryCountryWasSuggested = false;
});
document.getElementById('international-swift-code-input')?.addEventListener('input', event => {
    event.target.value = event.target.value.toUpperCase();
});
updatePayoutRegionFields();

document.getElementById('bank-onboarding-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();

    const payoutRegion = document.getElementById('payout-region-input').value;
    let payoutDetails;

    if (payoutRegion === 'international') {
        const swiftCode = document.getElementById('international-swift-code-input').value.trim();
        payoutDetails = {
            currency: document.getElementById('payout-currency-input').value,
            beneficiary_name: document.getElementById('international-account-holder-input').value.trim(),
            bank_name: document.getElementById('international-bank-name-input').value.trim(),
            account_bank: document.getElementById('international-account-bank-input').value.trim(),
            account_number: document.getElementById('international-account-number-input').value.trim(),
            routing_number: document.getElementById('international-routing-number-input').value.trim(),
            ...(swiftCode ? { swift_code: swiftCode } : {}),
            destination_branch_code: document.getElementById('international-destination-branch-input').value.trim(),
            beneficiary_address: document.getElementById('international-beneficiary-address-input').value.trim(),
            beneficiary_country: document.getElementById('international-beneficiary-country-input').value.trim().toUpperCase()
        };
    } else {
        const bankSelect = document.getElementById('bank-code-input');
        const settlementBank = bankSelect.value.trim();
        const bankName = bankSelect.options?.[bankSelect.selectedIndex]?.textContent?.trim() || settlementBank;
        payoutDetails = {
            settlementBank,
            bankName,
            accountNumber: document.getElementById('bank-account-input').value.trim(),
            businessName: document.getElementById('bank-business-name')?.value.trim()
        };
    }

    if (!pendingBankUserId || !pendingBankUserEmail) {
        const activeSupabase = window.supabaseClient || supabaseClient;
        const { data: userData, error: userErr } = await activeSupabase.auth.getUser();

        if (userErr || !userData?.user) {
            alert('Session context missing. Please sign in again.');
            return;
        }

        pendingBankUserId = userData.user.id;
        pendingBankUserEmail = userData.user.email;
        window.pendingBankUserId = pendingBankUserId;
        window.pendingBankUserEmail = pendingBankUserEmail;
    }

    const submitBtn = document.getElementById('submit-bank-btn');
    try {
        if (submitBtn) submitBtn.textContent = 'Linking Account...';
        if (submitBtn) submitBtn.disabled = true;

        await submitBankDetails(
            pendingBankUserId,
            pendingBankUserEmail,
            payoutRegion,
            payoutDetails
        );

    } catch (err) {
        console.error(err);
    } finally {
        if (submitBtn) submitBtn.textContent = 'Link Bank & Continue';
        if (submitBtn) submitBtn.disabled = false;
    }
});

window.addEventListener('DOMContentLoaded', () => {
    const urlParams = new URLSearchParams(window.location.search);
    const paymentRef = urlParams.get('reference') || urlParams.get('trxref');
    if (paymentRef) {
        urlParams.delete('reference');
        urlParams.delete('trxref');
        urlParams.delete('status');
        const query = urlParams.toString();
        window.history.replaceState(
            {},
            document.title,
            `${window.location.pathname}${query ? `?${query}` : ''}`
        );
        alert('Paystack has returned you to GleanWord. Your access will unlock after payment confirmation.');
        window.setTimeout(() => {
            if (typeof fetchWorks === 'function') fetchWorks(activeCategory);
        }, 2000);
    }
});

document.addEventListener("DOMContentLoaded", () => {
    const becomeAuthorBtn = document.getElementById("becomeAuthorBtn");
    const authorGuideModal = document.getElementById("authorGuideModal");
    const closeAuthorModal = document.getElementById("closeAuthorModal");
    const buyGuideBtn = document.getElementById("buyGuideBtn");

    if (becomeAuthorBtn && authorGuideModal) {
        becomeAuthorBtn.addEventListener("click", (e) => {
            e.preventDefault();
            authorGuideModal.style.display = "flex";
            authorGuideModal.classList.remove("hidden");
        });
    }

    if (closeAuthorModal && authorGuideModal) {
        closeAuthorModal.addEventListener("click", () => {
            authorGuideModal.style.display = "none";
            authorGuideModal.classList.add("hidden");
        });
    }

    window.addEventListener("click", (e) => {
        if (e.target === authorGuideModal) {
            authorGuideModal.style.display = "none";
            authorGuideModal.classList.add("hidden");
        }
    });

    if (buyGuideBtn) {
        buyGuideBtn.addEventListener("click", () => {
            authorGuideModal.style.display = "none";
            authorGuideModal.classList.add("hidden");

            const handbookSlug = 'welcome-author-the-official-gleanword-handbook';

            if (typeof openPaywallModal === "function") {
                openPaywallModal(handbookSlug);
            } else {
                const handbookCard = document.querySelector(`[data-slug="${handbookSlug}"]`) ||
                    document.querySelector('.book-card');
                const buyBtn = handbookCard ? handbookCard.querySelector('.buy-btn, .subscribe-btn, button') : null;

                if (buyBtn) {
                    buyBtn.click();
                } else {
                    alert('Please use the Buy Work button on the handbook card on your homepage to start checkout.');
                }
            }
        });
    }
});

function generateBookShareLink(bookSlug) {
    const baseUrl = window.location.origin + window.location.pathname;
    return `${baseUrl}?book=${bookSlug}`;
}

function showShareLinkModal(bookSlug) {
    const container = document.getElementById("bookShareContainer");
    const inputField = document.getElementById("shareLinkInput");
    const copyBtn = document.getElementById("copyShareLinkBtn");

    if (container && inputField) {
        const directLink = generateBookShareLink(bookSlug);
        inputField.value = directLink;
        container.style.display = "block";

        copyBtn.onclick = () => {
            navigator.clipboard.writeText(directLink).then(() => {
                copyBtn.textContent = "Copied!";
                setTimeout(() => { copyBtn.textContent = "Copy"; }, 2000);
            });
        };
    }
}

function copyCardLink(link) {
    navigator.clipboard.writeText(link).then(() => {
        alert(`🔗 Direct book link copied to clipboard!\n\n${link}`);
    }).catch(err => {
        console.error('Failed to copy link: ', err);
        prompt("Copy your book link below:", link);
    });
}

window.copyCardLink = function (link) {
    navigator.clipboard.writeText(link).then(() => {
        alert(`🔗 Direct book link copied to clipboard!\n\n${link}`);
    }).catch(err => {
        console.error('Failed to copy link: ', err);
        prompt("Copy your book link below:", link);
    });
};

let selectedComicFiles = [];

const comicFileInput = document.getElementById('comicFileInput');
if (comicFileInput) {
    comicFileInput.addEventListener('change', (e) => {
        const newFiles = Array.from(e.target.files);
        selectedComicFiles = selectedComicFiles.concat(newFiles);
        alert(`${selectedComicFiles.length} total comic page(s) selected and queued!`);
    });
}

const resourceModalForm = document.getElementById('resource-modal-form');

function getBankNameFromCode(code, fallbackName = '') {
    if (fallbackName && fallbackName !== code) {
        return fallbackName;
    }
    if (!code) return '';

    const bankSelect = document.getElementById('bank-code-input');
    if (bankSelect) {
        const matchingOption = Array.from(bankSelect.options).find(
            (opt) => opt.value === String(code).trim()
        );
        if (matchingOption) {
            return matchingOption.textContent.trim();
        }
    }

    return code;
}