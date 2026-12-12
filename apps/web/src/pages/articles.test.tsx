import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Notifications } from '@/components/common/notifications';
import { server } from '@/tests/mocks/server';
import { render } from '@/tests/test-utils';

import { useNotificationsStore } from '@/stores/notifications';

import type { StreamlinedLink } from '@/types/links';

import ArticlesPage from './articles';

const router = vi.hoisted(() => ({ navigate: vi.fn(), search: {} }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();

  return {
    ...actual,
    Link: ({ children }: { children: ReactNode }) => <a href="#article">{children}</a>,
    useNavigate: () => router.navigate,
    useSearch: () => router.search
  };
});

const API_URL = 'http://localhost:3000';
const EMPTY_TITLE = 'Your reading list is empty';
const LOAD_ERROR = "Couldn't load your articles";
const REFRESH_ERROR = "Couldn't refresh your articles. Showing the last loaded list.";
const LOAD_MORE_ERROR = "Couldn't load more articles.";

let sentinelVisible = false;

// Mirrors the browser: observing a visible target reports an intersection at once.
class FakeIntersectionObserver {
  constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}

  observe() {
    if (sentinelVisible) {
      queueMicrotask(() => this.callback([{ isIntersecting: true }]));
    }
  }

  disconnect() {}

  unobserve() {}
}

function article(
  id: string,
  title: string,
  overrides: Partial<StreamlinedLink> = {}
): StreamlinedLink {
  return {
    id,
    url: `https://example.com/${id}`,
    title,
    excerpt: `${title} excerpt`,
    author: null,
    favicon: null,
    coverImage: null,
    isArchived: false,
    isFavorite: false,
    isPaywalled: false,
    isRead: false,
    lastReadAt: null,
    priority: 'none',
    processingStatus: 'completed',
    publishedAt: null,
    readingProgress: 0,
    readingTime: 5,
    tags: [],
    highlights: [],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    timeAdded: '2025-01-01T00:00:00Z',
    timeSpentReading: 0,
    ...overrides
  };
}

function listResponse(result: StreamlinedLink[], nextCursor?: string) {
  return HttpResponse.json({
    message: 'ok',
    result,
    status: 200,
    pagination: {
      hasMore: !!nextCursor,
      limit: 20,
      nextCursor,
      totalReturned: result.length
    }
  });
}

function failure() {
  return HttpResponse.json({ message: 'boom', status: 500 }, { status: 500 });
}

function success() {
  return HttpResponse.json({ message: 'ok', result: {}, status: 200 });
}

function deferred() {
  let resolve!: (response: Response) => void;
  const settled = new Promise<Response>((done) => {
    resolve = done;
  });
  // ky retries a failed DELETE once, so each request needs its own unread body
  const respond = () => settled.then((response) => response.clone());

  return { respond, resolve };
}

function renderArticles() {
  return render(
    <>
      <ArticlesPage />
      <Notifications />
    </>
  );
}

async function chooseAction(
  user: ReturnType<typeof userEvent.setup>,
  articleIndex: number,
  action: string
) {
  await user.click(screen.getAllByRole('button', { name: 'More actions' })[articleIndex]!);
  await user.click(await screen.findByRole('menuitem', { name: action }));
}

beforeEach(() => {
  sentinelVisible = false;
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  server.use(
    http.get(`${API_URL}/tags`, () => HttpResponse.json({ message: 'ok', result: [] })),
    http.get(`${API_URL}/tags/groups`, () => HttpResponse.json({ message: 'ok', result: [] }))
  );
});

afterEach(() => {
  toast.dismiss();
  useNotificationsStore.getState().clear();
  vi.unstubAllGlobals();
});

describe('articles page query states', () => {
  it('shows an initial failure instead of an empty library and recovers on retry', async () => {
    let healthy = false;
    server.use(
      http.get(`${API_URL}/links`, () =>
        healthy ? listResponse([article('one', 'First article')]) : failure()
      )
    );
    const user = userEvent.setup();
    renderArticles();

    expect(await screen.findByText(LOAD_ERROR)).toBeInTheDocument();
    expect(screen.queryByText(EMPTY_TITLE)).not.toBeInTheDocument();

    healthy = true;
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('First article')).toBeInTheDocument();
    expect(screen.queryByText(LOAD_ERROR)).not.toBeInTheDocument();
  });

  it('shows the empty library for a successful empty result', async () => {
    server.use(http.get(`${API_URL}/links`, () => listResponse([])));
    renderArticles();

    expect(await screen.findByText(EMPTY_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(LOAD_ERROR)).not.toBeInTheDocument();
  });

  it('keeps loaded rows when a background refetch fails and recovers on retry', async () => {
    let healthy = true;
    server.use(
      http.get(`${API_URL}/links`, () =>
        healthy ? listResponse([article('one', 'First article')]) : failure()
      ),
      http.post(`${API_URL}/links/refetch/:id`, () => success())
    );
    const user = userEvent.setup();
    renderArticles();
    await screen.findByText('First article');

    healthy = false;
    await chooseAction(user, 0, 'Refresh');

    expect(await screen.findByText(REFRESH_ERROR)).toBeInTheDocument();
    expect(screen.getByText('First article')).toBeInTheDocument();
    expect(screen.queryByText(LOAD_ERROR)).not.toBeInTheDocument();

    healthy = true;
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.queryByText(REFRESH_ERROR)).not.toBeInTheDocument());
  });

  it('does not reload a failed next page until the user retries', async () => {
    sentinelVisible = true;
    let healthy = false;
    let nextPageRequests = 0;
    let firstPageRequests = 0;
    server.use(
      http.get(`${API_URL}/links`, ({ request }) => {
        if (new URL(request.url).searchParams.get('cursor')) {
          nextPageRequests++;
          return healthy ? listResponse([article('two', 'Second article')]) : failure();
        }

        firstPageRequests++;
        return listResponse([article('one', 'First article')], 'page-2');
      }),
      http.post(`${API_URL}/links/refetch/:id`, () => success())
    );
    const user = userEvent.setup();
    renderArticles();

    expect(await screen.findByText(LOAD_MORE_ERROR)).toBeInTheDocument();
    expect(screen.getByText('First article')).toBeInTheDocument();
    expect(screen.queryByText(REFRESH_ERROR)).not.toBeInTheDocument();

    const failedAttempts = nextPageRequests;

    // a successful background refetch clears the query error, which must not restart auto-loading
    await chooseAction(user, 0, 'Refresh');
    await waitFor(() => expect(firstPageRequests).toBe(2));
    await screen.findByText('Link queued for reprocessing');

    expect(screen.getByText(LOAD_MORE_ERROR)).toBeInTheDocument();
    expect(nextPageRequests).toBe(failedAttempts);

    healthy = true;
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Second article')).toBeInTheDocument();
    expect(screen.getByText('First article')).toBeInTheDocument();
    expect(screen.queryByText(LOAD_MORE_ERROR)).not.toBeInTheDocument();
  });
});

describe('articles page operation feedback', () => {
  const operations = [
    {
      action: 'Archive',
      handler: (resolver: () => Promise<Response>) => http.patch(`${API_URL}/links/:id`, resolver),
      loading: 'Updating...',
      done: 'Archived and marked as read',
      failed: "Couldn't update the link"
    },
    {
      action: 'Delete article',
      handler: (resolver: () => Promise<Response>) => http.delete(`${API_URL}/links/:id`, resolver),
      loading: 'Deleting link',
      done: 'Link deleted',
      failed: "Couldn't delete the link"
    },
    {
      action: 'Refresh',
      handler: (resolver: () => Promise<Response>) =>
        http.post(`${API_URL}/links/refetch/:id`, resolver),
      loading: 'Requesting for reprocessing...',
      done: 'Link queued for reprocessing',
      failed: "Couldn't queue the link for reprocessing"
    }
  ];

  const outcomes = operations.flatMap((operation) => [
    { ...operation, name: 'succeeds', response: success, message: operation.done },
    { ...operation, name: 'fails', response: failure, message: operation.failed }
  ]);

  it.each(outcomes)(
    'settles the loading toast when $action $name',
    async ({ action, handler, loading, response, message }) => {
      const request = deferred();
      server.use(
        http.get(`${API_URL}/links`, () => listResponse([article('one', 'First article')])),
        handler(request.respond)
      );
      const user = userEvent.setup();
      renderArticles();
      await screen.findByText('First article');

      await chooseAction(user, 0, action);
      expect(await screen.findByText(loading)).toBeInTheDocument();
      expect(screen.getAllByText(loading)).toHaveLength(1);

      request.resolve(response());

      expect(await screen.findByText(message)).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByText(loading)).not.toBeInTheDocument());
    }
  );

  it('keeps other operations loading when they settle in reverse order', async () => {
    const removal = deferred();
    const reprocess = deferred();
    server.use(
      http.get(`${API_URL}/links`, () =>
        listResponse([article('one', 'First article'), article('two', 'Second article')])
      ),
      http.delete(`${API_URL}/links/one`, removal.respond),
      http.post(`${API_URL}/links/refetch/two`, reprocess.respond)
    );
    const user = userEvent.setup();
    renderArticles();
    await screen.findByText('First article');

    await chooseAction(user, 0, 'Delete article');
    await chooseAction(user, 1, 'Refresh');
    await screen.findByText('Requesting for reprocessing...');

    reprocess.resolve(success());

    await waitFor(() =>
      expect(screen.queryByText('Requesting for reprocessing...')).not.toBeInTheDocument()
    );
    expect(screen.getByText('Deleting link')).toBeInTheDocument();

    removal.resolve(failure());

    await waitFor(() => expect(screen.queryByText('Deleting link')).not.toBeInTheDocument());
  });

  it('tracks repeated operations on one article separately', async () => {
    const requests = [deferred(), deferred()];
    let count = 0;
    server.use(
      http.get(`${API_URL}/links`, () => listResponse([article('one', 'First article')])),
      http.patch(`${API_URL}/links/one`, () => requests[count++]!.respond())
    );
    const user = userEvent.setup();
    renderArticles();
    await screen.findByText('First article');

    const favorite = screen.getByRole('button', { name: 'Favorite this article' });
    await user.click(favorite);
    await user.click(favorite);
    await waitFor(() => expect(screen.getAllByText('Updating...')).toHaveLength(2));
    await waitFor(() => expect(count).toBe(2));

    requests[1]!.resolve(failure());

    await waitFor(() => expect(screen.getAllByText('Updating...')).toHaveLength(1));

    requests[0]!.resolve(success());

    await waitFor(() => expect(screen.queryByText('Updating...')).not.toBeInTheDocument());
  });

  it('treats an article as live again after its deletion fails', async () => {
    let processingStatus: StreamlinedLink['processingStatus'] = 'processing';
    let detailRequests = 0;
    server.use(
      http.get(`${API_URL}/links`, () =>
        listResponse([article('one', 'First article', { processingStatus })])
      ),
      http.get(`${API_URL}/links/one`, () => {
        detailRequests++;
        return success();
      }),
      http.delete(`${API_URL}/links/one`, () => failure()),
      http.post(`${API_URL}/links/refetch/one`, () => success())
    );
    const user = userEvent.setup();
    renderArticles();
    await screen.findByRole('button', { name: 'More actions' });

    await chooseAction(user, 0, 'Delete article');
    await screen.findByText("Couldn't delete the link");

    processingStatus = 'completed';
    await chooseAction(user, 0, 'Refresh');

    await waitFor(() => expect(detailRequests).toBe(1));
  });
});
