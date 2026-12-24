import type { DiscoveryFilters, DiscoveryPage, PlanRequest, WatchProvider } from '@ladarr/shared/types';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ArrowUpDown, SlidersHorizontal } from 'lucide-react';
import { ActionMenu, Avatar, Button, Dropdown, EmptyState, Field, Gallery, Group, Panel, SearchField, Slider, Spinner, SubMenu, Text, Tile } from 'nebula';
import { useEffect, useRef, useState } from 'react';
import { Link as RouterLink, useNavigate, useSearchParams } from 'react-router';
import { Alert } from '../../components/alert.tsx';
import { LoadFailed } from '../../components/index.ts';
import { api } from '../../lib/api.ts';
import { discoverySearch, posterUrl } from '../../lib/format.ts';
import { t } from '../../i18n/index.ts';
import { ResultItem } from '../search/result-item.tsx';
import { useLive } from '../../lib/live.ts';
import { AddManuallyDialog, ImportBackupDialog } from '../library/catalog-import.tsx';
import { BulkActions, PlanDialog, useSelection } from '../library/library-bulk.tsx';

// The page has the margins of the app, as the catalog does.
const page = 'grid gap-8 p-6';
// The header has a centered column, and its content aligns at its left edge. On a narrow screen it has the width of the posters.
const column = 'mx-auto w-[min(1200px,calc(100%-40px))] max-sm:w-full';
// The rows span the window. The column is as wide as the columns of thumbnails that fit in it, so the room that a
// column does not fill goes in equal parts to each side (10rem per thumbnail and 1.5rem between them). On a narrow
// screen the gallery has its own columns, so the tiles take the whole width.
const tiles = 'mx-auto w-[calc(round(down,calc(100%+1.5rem),11.5rem)-1.5rem)] max-sm:w-full';
// The people take one row of the column. Each one hides when the column has no room for it, so it also leaves the Tab
// order and the screen reader. A person is 6rem wide with 1.5rem between them. On a phone the row is a grid of columns
// of 4.5rem at least, with 0.5rem between them. The widest column has room for 10.
const oneRow = [
  '',
  'sm:@max-[13.5rem]:hidden max-sm:@max-[9.5rem]:hidden',
  'sm:@max-[21rem]:hidden max-sm:@max-[14.5rem]:hidden',
  'sm:@max-[28.5rem]:hidden max-sm:@max-[19.5rem]:hidden',
  'sm:@max-[36rem]:hidden max-sm:@max-[24.5rem]:hidden',
  'sm:@max-[43.5rem]:hidden max-sm:@max-[29.5rem]:hidden',
  'sm:@max-[51rem]:hidden max-sm:@max-[34.5rem]:hidden',
  'sm:@max-[58.5rem]:hidden max-sm:@max-[39.5rem]:hidden',
  'sm:@max-[66rem]:hidden max-sm:@max-[44.5rem]:hidden',
  'sm:@max-[73.5rem]:hidden max-sm:@max-[49.5rem]:hidden',
];

// The filters of the panel. An empty value leaves its filter out. The region is the country of origin of the titles.
type Rating = readonly [number, number];
type Filters = { from: string; to: string; genre: string; rating: Rating; region: string; providers: number[] };

const ratingOf = (value: string | null, fallback: number) => {
  const rating = Number(value?.trim() || fallback);
  return rating >= 0 && rating <= 10 ? rating : fallback;
};

// The country of the streaming services when the list has every country.
const servicesRegion = 'US';

// A country can have hundreds of services, so the panel shows a part of them at a time.
const servicesShown = 40;

// The filter lists change rarely, so the page keeps them for a day.
const listsTtl = 24 * 60 * 60_000;

// The filters of the discovery page. The genres of movies and series share one list, and the server maps each one to
// the genre of the two media types. The streaming services belong to the country of the list, or to the United States
// when the list has every country.
function FilterPanel({ filters, lists, providers, onChange }: { filters: Filters; lists?: DiscoveryFilters; providers?: WatchProvider[]; onChange: (filters: Filters) => void }) {
  const [search, setSearch] = useState('');
  const [shown, setShown] = useState(servicesShown);
  const [rating, setRating] = useState<Rating>();
  const [ratingMin, ratingMax] = filters.rating;
  useEffect(() => setRating(undefined), [ratingMin, ratingMax]);
  const term = search.trim().toLowerCase();
  const matches = (providers ?? []).filter((provider) => provider.name.toLowerCase().includes(term));
  // A service that is on in the country turns on, and the others turn off. A new country starts with no service.
  const toggleProvider = (id: number, checked: boolean) =>
    onChange({
      ...filters,
      providers: checked ? [...filters.providers, id] : filters.providers.filter((other) => other !== id),
    });

  return (
    <div className="grid gap-5">
      <div className="grid grid-cols-2 gap-3">
        <Field
          label={t('From')}
          type="date"
          width="full"
          value={filters.from}
          onChange={(event) => onChange({ ...filters, from: event.target.value })}
        />
        <Field
          label={t('To')}
          type="date"
          width="full"
          value={filters.to}
          onChange={(event) => onChange({ ...filters, to: event.target.value })}
        />
      </div>
      <Dropdown
        label={t('Genre')}
        width="full"
        value={filters.genre}
        options={[
          { value: '', label: t('All genres') },
          ...(lists?.genres ?? []).map((genre) => ({ value: genre.name, label: genre.name })),
        ]}
        onValueChange={(value) => onChange({ ...filters, genre: value ?? '' })}
      />
      <div>
        <Text variant="small">{t('TMDB rating')}</Text>
        <Slider
          label={[t('Minimum TMDB rating'), t('Maximum TMDB rating')]}
          min={0}
          max={10}
          step={0.1}
          stagger={20}
          thumbCollisionBehavior="none"
          value={rating ?? filters.rating}
          formatValue={(value) => String(value)}
          onValueChange={setRating}
          onValueCommitted={(value) => {
            if (value[0] !== ratingMin || value[1] !== ratingMax) onChange({ ...filters, rating: value });
          }}
        />
      </div>
      <div className="grid gap-3">
        <Dropdown
          label={t('Country')}
          width="full"
          reserve={false}
          value={filters.region}
          options={[
            { value: '', label: t('All countries') },
            ...(lists?.regions ?? []).map((region) => ({ value: region.code, label: region.name })),
          ]}
          onValueChange={(value) => {
            onChange({ ...filters, region: value ?? '', providers: [] });
            setSearch('');
            setShown(servicesShown);
          }}
        />
        <SearchField
          aria-label={t('Search services')}
          placeholder={t('Search services')}
          value={search}
          onChange={(value) => {
            setSearch(value);
            setShown(servicesShown);
          }}
        />
        <div className="grid grid-cols-5 gap-1.5">
          {matches.slice(0, shown).map((provider) => (
            <Tile
              key={provider.id}
              label={provider.name}
              image={posterUrl(provider.logoPath, 'w92')}
              selected={filters.providers.includes(provider.id)}
              onSelectedChange={() => toggleProvider(provider.id, !filters.providers.includes(provider.id))}
            />
          ))}
        </div>
        {matches.length > shown && (
          <Button variant="ghost" className="justify-self-start" onClick={() => setShown(shown + servicesShown)}>
            {t('Show more')}
          </Button>
        )}
      </div>
    </div>
  );
}

// The titles of TMDB, or the titles of the library with the same search, filters, and sort. A poster opens the title
// page, and the button of a poster that is not in the library adds it.
export function Discovery() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const library = params.has('catalog');
  const term = params.get('q')?.trim() ?? '';
  const selectedType = params.get('type');
  const type = selectedType === 'movie' || selectedType === 'tv' ? selectedType : 'all';
  const ratingMin = ratingOf(params.get('ratingMin'), 0);
  const ratingMax = ratingOf(params.get('ratingMax'), 10);
  const filters: Filters = {
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
    genre: params.get('genre') ?? '',
    rating: ratingMin <= ratingMax ? [ratingMin, ratingMax] : [0, 10],
    region: params.get('region') ?? '',
    providers: (params.get('providers') ?? '').split(',').filter((id) => /^\d+$/.test(id)).map(Number),
  };
  function update(values: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(values)) {
      if (value) next.set(name, value);
      else next.delete(name);
    }
    void navigate({ search: discoverySearch(next) });
  }
  function setFilters({ from, to, genre, rating: [min, max], region, providers }: Filters) {
    update({
      from, to, genre,
      ratingMin: min > 0 ? String(min) : '',
      ratingMax: max < 10 ? String(max) : '',
      region,
      providers: providers.join(','),
    });
  }
  // The lists of the filter panel load with the page, so the panel opens with them ready. The server keeps them for a
  // day, so the page asks for them again only after that.
  const lists = useQuery<DiscoveryFilters>({ queryKey: ['/discovery/filters'], staleTime: listsTtl });
  const providers = useQuery<WatchProvider[]>({
    queryKey: ['/discovery/providers', filters.region || servicesRegion],
    queryFn: () => api<WatchProvider[]>(`/discovery/providers?region=${encodeURIComponent(filters.region || servicesRegion)}`),
    staleTime: listsTtl,
  });
  // Only a title of the library has a download.
  const sortFields = [
    { value: 'popularity', label: t('Popularity') },
    { value: 'release', label: t('Release date') },
    { value: 'rating', label: t('TMDB rating') },
    ...(library ? [{ value: 'available', label: t('Available') }] : []),
  ];
  const initialSort = 'popularity.desc';
  const sort = sortFields.flatMap(({ value }) => [`${value}.asc`, `${value}.desc`]).find((value) => value === params.get('sort')) ?? initialSort;
  const [sortField, direction] = sort.split('.');
  const ascending = direction === 'asc';
  const setSort = (value: string) => update({ sort: value === initialSort ? '' : value });
  const request = new URLSearchParams(params);
  request.delete('page');
  // The server names the scope of the titles of the library `library`.
  request.delete('catalog');
  if (library) request.set('library', '1');
  request.set('sort', sort);
  if (filters.region) request.set('country', filters.region);
  else request.delete('country');
  // A service also needs the country where it streams.
  if (filters.providers.length) request.set('region', filters.region || servicesRegion);
  else request.delete('region');
  const query = `/discovery?${request}`;
  const selection = useSelection();
  const [removal, setRemoval] = useState<PlanRequest | null>(null);
  const [importing, setImporting] = useState(false);
  const [addingManually, setAddingManually] = useState(false);
  useEffect(() => selection.clear(), [query]);
  const { data, error, isFetchingNextPage, fetchNextPage, hasNextPage, refetch } = useInfiniteQuery({
    queryKey: [query],
    queryFn: ({ pageParam }) => api<DiscoveryPage>(`${query}&page=${pageParam}`),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.page < last.totalPages ? last.page + 1 : undefined),
  });
  useLive('library.changed', () => {
    if (library) void refetch();
  });
  const pages = data?.pages ?? [];
  // TMDB repeats a title when the order of a list changes between two pages, so the list keeps the first one.
  const seen = new Set<string>();
  // A search of TMDB sorts the titles of each page only, so a new page goes at the end of the list.
  const shown = pages.flatMap((page) => {
    const results = page.rows.flatMap((row) => row.results);
    return term && !library ? results.sort((a, b) => (a.sortKey ?? Infinity) - (b.sortKey ?? Infinity)) : results;
  }).filter((result) => {
    const key = `${result.mediaType}:${result.tmdbId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const seenPeople = new Set<number>();
  const people = pages.flatMap((page) => page.people ?? []).filter((person) => {
    if (seenPeople.has(person.id)) return false;
    seenPeople.add(person.id);
    return true;
  });
  const hasResults = shown.length > 0 || people.length > 0;
  // With no title in the library and no filter, the type menu has nothing to act on.
  const filtered = Boolean(term || selectedType || filters.from || filters.to || filters.genre || params.get('ratingMin') || params.get('ratingMax') || filters.region || filters.providers.length);
  const libraryEmpty = library && Boolean(data) && !hasResults && !filtered;
  // The end of the page takes the next page before it reaches the screen.
  const more = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = more.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && !isFetchingNextPage && !error) void fetchNextPage();
    }, { rootMargin: '600px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [error, fetchNextPage, hasNextPage, isFetchingNextPage]);

  return (
    <div className={page}>
      <div className={`${column} flex flex-wrap items-center justify-between gap-4`}>
        <SubMenu
          aria-label={t('Source')}
          value={library ? 'library' : 'discovery'}
          // Discovery has no download of a title.
          onValueChange={(key) => update({ catalog: key === 'library' ? '1' : '', ...(key === 'discovery' && sort.startsWith('available.') ? { sort: '' } : {}) })}
          items={[
            { value: 'discovery', label: t('Discovery') },
            { value: 'library', label: t('My catalog') },
          ]}
        />
        <div className="flex flex-wrap items-center gap-4 max-sm:w-full max-sm:gap-2">
          {library && <BulkActions selection={selection} onRemove={setRemoval} />}
          {!libraryEmpty && (
            <SubMenu
              aria-label={t('Type')}
              value={type}
              onValueChange={(key) => update({ type: key === 'all' ? '' : key })}
              items={[
                { value: 'all', label: t('All') },
                { value: 'movie', label: t('Movies') },
                { value: 'tv', label: t('Series') },
              ]}
            />
          )}
          <div className="flex items-center gap-4 max-sm:gap-2 max-sm:ml-auto">
            <Group>
              <Dropdown label={t('Sort by')} hideLabel reserve={false} icon={<ArrowUpDown />} value={sortField} options={sortFields} onValueChange={(field) => setSort(`${field}.${direction}`)} />
              <Button iconOnly aria-label={t(ascending ? 'Ascending' : 'Descending')} onClick={() => setSort(`${sortField}.${ascending ? 'desc' : 'asc'}`)}>
                {ascending ? <ArrowUp /> : <ArrowDown />}
              </Button>
            </Group>
            <Panel
              label={t('Filters')}
              title={t('Apply filter')}
              trigger={
                <Button iconOnly aria-label={t('Filters')}>
                  <SlidersHorizontal />
                </Button>
              }
            >
              <FilterPanel filters={filters} lists={lists.data} providers={providers.data} onChange={setFilters} />
            </Panel>
            <ActionMenu label={t('More actions')} items={[{ label: t('Import'), onClick: () => setImporting(true) }, { label: t('Add manually'), onClick: () => setAddingManually(true) }]} />
          </div>
        </div>
      </div>
      <ImportBackupDialog open={importing} onClose={() => setImporting(false)} />
      <AddManuallyDialog open={addingManually} onClose={() => setAddingManually(false)} />
      <PlanDialog request={removal} onClose={() => setRemoval(null)} onDone={() => selection.clear()} />
      {pages[0]?.needsMatch && <Alert tone="warning">{t('This ID does not match exactly one series. Select the right one.')}</Alert>}
      {error && !hasResults ? (
        <LoadFailed onRetry={() => void refetch()} />
      ) : !data || (!hasResults && hasNextPage) ? (
        <div className="grid min-h-96 place-items-center">
          <Spinner size="lg" label={t('Loading')} />
        </div>
      ) : !hasResults ? (
        <EmptyState>{libraryEmpty ? t('Your catalog is empty. Search for a title to add it.') : t(term || library ? 'No titles match.' : 'No titles.')}</EmptyState>
      ) : (
        <>
          {people.length > 0 && (
            <div className={`${column} @container`}>
              <Gallery>
                {people.slice(0, oneRow.length).map((person, index) => (
                  <RouterLink key={person.id} className={oneRow[index]} to={`/catalog/person/${person.id}`}>
                    <Avatar image={posterUrl(person.profilePath) ?? ''} name={person.name} />
                  </RouterLink>
                ))}
              </Gallery>
            </div>
          )}
          <div className={tiles}>
            <Gallery>
              {shown.map((result) => {
                const key = `${result.mediaType}:${result.tmdbId}`;
                return <ResultItem key={key} result={result} selected={term || library ? selection.has(key) : undefined} onSelectedChange={term || library ? () => selection.toggle(key) : undefined} />;
              })}
            </Gallery>
          </div>
        </>
      )}
      {/* With no result yet, the spinner of the first load stays. */}
      {isFetchingNextPage && hasResults && (
        <div className="grid place-items-center">
          <Spinner label={t('Loading')} />
        </div>
      )}
      {hasNextPage && <div ref={more} aria-hidden="true" className="h-px" />}
    </div>
  );
}
