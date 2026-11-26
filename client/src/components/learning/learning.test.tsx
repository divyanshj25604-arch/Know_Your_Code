import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BookmarkView, TourView } from '@kyc/contracts';
import { api, ApiError } from '../../api/client';
import { BookmarkButton, Bookmarks } from './Bookmarks';
import { TourBar } from './TourBar';

const tour: TourView = {
  stops: [
    { path: 'src/a.js', line: 1, title: 'Entry', why: 'Where it starts.', symbolKey: null },
    { path: 'src/b.js', line: 5, title: 'Router', why: 'Routes requests.', symbolKey: null },
    { path: 'src/c.js', line: 9, title: 'Handler', why: 'Does the work.', symbolKey: null },
  ],
};

const bookmark = (over: Partial<BookmarkView> = {}): BookmarkView => ({
  id: 'b1',
  path: 'src/a.js',
  symbolKey: null,
  startLine: 3,
  endLine: 3,
  commitSha: null,
  label: 'login',
  note: null,
  createdAt: '2026-11-01T00:00:00Z',
  ...over,
});
const stop = { path: 'src/a.js', startLine: 3, endLine: 3, symbolKey: null, label: 'login' };

afterEach(() => vi.restoreAllMocks());

describe('TourBar', () => {
  // Snapshot ids are unique per test: the tour is cached per snapshot.
  it('shows the position as "Stop N of M", never a visit history', async () => {
    vi.spyOn(api, 'tour').mockResolvedValue(tour);
    render(
      <TourBar
        snapshotId="tour-pos"
        currentPath="src/b.js"
        currentLine={5}
        onGo={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText('Stop 2 of 3')).toBeInTheDocument();
    expect(screen.queryByText(/visited/i)).not.toBeInTheDocument();
    // No stop is ticked: nothing records which stops were seen.
    expect(within(screen.getByRole('list', { name: 'Tour stops' })).queryByText('✓')).not.toBeInTheDocument();
  });

  it('reports a failed tour fetch as an error with Retry, not as an empty tour', async () => {
    const spy = vi
      .spyOn(api, 'tour')
      .mockRejectedValueOnce(new ApiError('SERVICE_UNAVAILABLE', 'Down.', true, 503))
      .mockResolvedValueOnce(tour);
    const user = userEvent.setup();
    render(
      <TourBar
        snapshotId="tour-err"
        currentPath={null}
        currentLine={null}
        onGo={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent("The guided tour couldn't be loaded.");
    expect(screen.queryByText(/No tour stops/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('3 stops')).toBeInTheDocument();
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('Bookmarks', () => {
  it('offers Retry when the list fails to load', async () => {
    vi.spyOn(api, 'bookmarks')
      .mockRejectedValueOnce(new ApiError('SERVICE_UNAVAILABLE', 'Down.', true, 503))
      .mockResolvedValueOnce({ bookmarks: [bookmark()] });
    const user = userEvent.setup();
    render(<Bookmarks repositoryId="bm-retry" onOpen={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your bookmarks.');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'login' })).toBeInTheDocument();
  });

  it('a saved bookmark appears in the list without a remount, and the button says Bookmarked', async () => {
    vi.spyOn(api, 'bookmarks')
      .mockResolvedValueOnce({ bookmarks: [] })
      .mockResolvedValue({ bookmarks: [bookmark()] });
    const save = vi.spyOn(api, 'saveBookmark').mockResolvedValue(bookmark());
    const user = userEvent.setup();
    render(
      <>
        <BookmarkButton repositoryId="bm-save" commitSha={null} stop={stop} />
        <Bookmarks repositoryId="bm-save" onOpen={() => undefined} />
      </>,
    );
    expect(await screen.findByText('No bookmarks yet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Bookmark' }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('button', { name: 'login' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bookmarked' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows Bookmarked for a place that is already bookmarked, and does not save it twice', async () => {
    vi.spyOn(api, 'bookmarks').mockResolvedValue({ bookmarks: [bookmark()] });
    const save = vi.spyOn(api, 'saveBookmark').mockResolvedValue(bookmark());
    const user = userEvent.setup();
    render(<BookmarkButton repositoryId="bm-existing" commitSha={null} stop={stop} />);
    const button = await screen.findByRole('button', { name: 'Bookmarked' });
    expect(button).toHaveAttribute('aria-pressed', 'true');
    await user.click(button);
    expect(save).not.toHaveBeenCalled();
  });
});
