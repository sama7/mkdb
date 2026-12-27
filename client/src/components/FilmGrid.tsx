import { useState, useEffect } from 'react';
import FilmCard from './FilmCard'; // A component to display each film's poster
import Filters from './Filters'; // A component to handle filtering options
import HideFilms from './HideFilms';
import Pagination from './Pagination'; // A component to handle pagination of films
import Spinner from 'react-bootstrap/Spinner';
import type { FilmRanking, FiltersState } from '../types';
import { useHideFilms } from '../hideFilms';

const FilmGrid = () => {
    const [films, setFilms] = useState<FilmRanking[]>([]);
    const [filters, setFilters] = useState<FiltersState>({
        minYear: undefined,
        maxYear: undefined,
        minRatings: undefined,
        maxRatings: undefined,
        genres: undefined,
    });
    const hide = useHideFilms();
    const [page, setPage] = useState(1);
    const filmsPerPage = 100;
    const [totalPages, setTotalPages] = useState(10);
    const [columns, setColumns] = useState(5);
    const [isLoading, setLoading] = useState(true);

    useEffect(() => {
        const handleResize = () => {
            const width = window.innerWidth;
            if (width <= 991) {
                setColumns(4);
            } else {
                setColumns(5);
            }
        };
        handleResize(); // Set initial columns count
        window.addEventListener('resize', handleResize);
        return () => window.removeEventListener('resize', handleResize);
    }, []);

    // Back to page 1 whenever the set of hidden films changes.
    useEffect(() => { setPage(1); }, [hide.paramsKey]);

    useEffect(() => {
        let cancelled = false;
        const fetchFilms = async () => {
            try {
                const response = await fetch(`/api/rankings?page=${page}&filters=${encodeURIComponent(JSON.stringify({ ...filters, ...JSON.parse(hide.paramsKey) }))}`);
                const rows = await response.json() as FilmRanking[];
                if (cancelled) return;   // a newer request has replaced this one
                setFilms(rows);
                console.log(`Query returned ${rows.length} rows.`);
                if (rows.length === 0) {
                    // empty result, but still show one page rather than zero
                    setTotalPages(1);
                } else if (Number(rows[0].total_count) > 1000) {
                    // don't want to display more than 10 pages even if 1,001 results
                    setTotalPages(10);
                    console.log(`total_count: ${rows[0].total_count}`);
                } else {
                    // total_count > 0 and <= 1000
                    setTotalPages(Math.ceil(Number(rows[0].total_count) / filmsPerPage));
                    console.log(`total_count: ${rows[0].total_count}`);
                }
            } catch (error) {
                console.error('Error fetching film rankings:', error);
            } finally {
                setLoading(false);
            }
        };
        fetchFilms();
        return () => { cancelled = true; };
    }, [filters, page, hide.paramsKey]);

    const handleFiltersChange = (newFilters: FiltersState) => {
        // Replace rather than merge: <Filters> owns the whole filter state and
        // emits it in full, so merging would resurrect filters the user just
        // cleared (removed keys are absent, not empty).
        setFilters(newFilters);
        setPage(1); // Reset to first page when filters change
    };

    const handlePageChange = (newPage: number) => {
        setPage(newPage);
    };

    if (isLoading) {
        return (
            <div className="mb-4">
                <h3 className="my-3">Top Ranked Films</h3>
                <Filters filters={filters} onFiltersChange={handleFiltersChange} defaultMinRatings={10} />
                <HideFilms hide={hide} />
                <Spinner data-bs-theme="dark" animation="border" role="status">
                    <span className="visually-hidden">Loading...</span>
                </Spinner>
            </div>
        );
    }

    return (
        <div className="mb-4">
            <h3 className="my-3">Top Ranked Films</h3>
            <Filters filters={filters} onFiltersChange={handleFiltersChange} defaultMinRatings={10} />
            <HideFilms hide={hide} />
            <div className="film-grid container" style={{
                display: 'grid',
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                gap: '5px'  /* reduce gap between items */
            }}>
                {films.map((film) => (
                    <FilmCard key={film.slug} film={film} />
                ))}
            </div>
            <Pagination currentPage={page} totalPages={totalPages} onPageChange={handlePageChange} />
        </div>
    );
};

export default FilmGrid;
