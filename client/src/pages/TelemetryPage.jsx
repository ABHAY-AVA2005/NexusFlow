import React, { useCallback, useEffect, useState } from 'react';
import { Filter, RotateCcw } from 'lucide-react';
import { fetchTelemetry } from '../services/api';
import { Pagination } from '../components/Pagination';
import { EmptyState, ErrorBanner, LoadingState } from '../components/StateNotice';
import { formatDateTime, formatMetric } from '../utils/formatters';

const INITIAL_FILTERS = {
  deviceId: '',
  deviceType: '',
  location: '',
  from: '',
  to: '',
  minTemperature: '',
  maxTemperature: '',
  minPressure: '',
  maxPressure: '',
  minVibration: '',
  maxVibration: '',
  sort: 'desc',
  limit: '25'
};

export function TelemetryPage({ liveTelemetryEvent, refreshSignal }) {
  const [draftFilters, setDraftFilters] = useState(INITIAL_FILTERS);
  const [appliedFilters, setAppliedFilters] = useState(INITIAL_FILTERS);
  const [page, setPage] = useState(1);

  const [records, setRecords] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [errorDetails, setErrorDetails] = useState([]);
  const [liveReceivedCount, setLiveReceivedCount] = useState(0);

  const loadTelemetry = useCallback(async (targetPage, filters) => {
    setLoading(true);
    setError('');
    setErrorDetails([]);

    try {
      const params = {
        page: targetPage,
        limit: filters.limit,
        sort: filters.sort,
        deviceId: filters.deviceId,
        deviceType: filters.deviceType,
        location: filters.location,
        minTemperature: filters.minTemperature,
        maxTemperature: filters.maxTemperature,
        minPressure: filters.minPressure,
        maxPressure: filters.maxPressure,
        minVibration: filters.minVibration,
        maxVibration: filters.maxVibration,
        from: filters.from ? new Date(filters.from).toISOString() : '',
        to: filters.to ? new Date(filters.to).toISOString() : ''
      };

      const res = await fetchTelemetry(params);
      setRecords(Array.isArray(res.data) ? res.data : []);
      setPagination(res.pagination || null);
    } catch (err) {
      setError(err.message || 'Failed to load telemetry records.');
      setErrorDetails(err.errors || []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadTelemetry(page, appliedFilters);
  }, [loadTelemetry, page, appliedFilters, refreshSignal]);

  // Prepend live WebSocket telemetry when viewing page 1 in newest-first order with no incompatible filters
  useEffect(() => {
    if (!liveTelemetryEvent) return;
    setLiveReceivedCount((c) => c + 1);

    const hasFilters =
      appliedFilters.deviceId ||
      appliedFilters.deviceType ||
      appliedFilters.location ||
      appliedFilters.from ||
      appliedFilters.to ||
      appliedFilters.minTemperature ||
      appliedFilters.maxTemperature ||
      appliedFilters.minPressure ||
      appliedFilters.maxPressure ||
      appliedFilters.minVibration ||
      appliedFilters.maxVibration;

    if (page === 1 && appliedFilters.sort === 'desc' && !hasFilters) {
      const incomingId = liveTelemetryEvent.id || liveTelemetryEvent._id;
      setRecords((prev) => {
        if (incomingId && prev.some((r) => (r._id || r.id) === incomingId)) {
          return prev;
        }
        const maxRows = Number(appliedFilters.limit) || 25;
        return [liveTelemetryEvent, ...prev].slice(0, maxRows);
      });
    }
  }, [liveTelemetryEvent, page, appliedFilters]);

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    setDraftFilters((prev) => ({ ...prev, [name]: value }));
  };

  const handleApply = (e) => {
    e.preventDefault();
    setPage(1);
    setAppliedFilters({ ...draftFilters });
  };

  const handleReset = () => {
    setDraftFilters(INITIAL_FILTERS);
    setAppliedFilters(INITIAL_FILTERS);
    setPage(1);
  };

  return (
    <div className="stack-lg">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Telemetry Filters</h2>
            <p className="panel-subtitle">Query MongoDB Time-Series telemetry via GET /api/telemetry</p>
          </div>
          {liveReceivedCount > 0 && (
            <span className="badge badge-info">
              {liveReceivedCount} live WS reading(s) received
            </span>
          )}
        </div>

        <form className="filter-grid" onSubmit={handleApply}>
          <label className="field">
            <span>Device ID</span>
            <input
              type="text"
              name="deviceId"
              value={draftFilters.deviceId}
              onChange={handleInputChange}
              placeholder="e.g. sensor-001"
            />
          </label>

          <label className="field">
            <span>Device Type</span>
            <input
              type="text"
              name="deviceType"
              value={draftFilters.deviceType}
              onChange={handleInputChange}
              placeholder="e.g. temperature-sensor"
            />
          </label>

          <label className="field">
            <span>Location</span>
            <input
              type="text"
              name="location"
              value={draftFilters.location}
              onChange={handleInputChange}
              placeholder="e.g. plant-a"
            />
          </label>

          <label className="field">
            <span>From</span>
            <input
              type="datetime-local"
              name="from"
              value={draftFilters.from}
              onChange={handleInputChange}
            />
          </label>

          <label className="field">
            <span>To</span>
            <input
              type="datetime-local"
              name="to"
              value={draftFilters.to}
              onChange={handleInputChange}
            />
          </label>

          <label className="field">
            <span>Min Temp (°C)</span>
            <input
              type="number"
              step="any"
              name="minTemperature"
              value={draftFilters.minTemperature}
              onChange={handleInputChange}
              placeholder="e.g. 20"
            />
          </label>

          <label className="field">
            <span>Max Temp (°C)</span>
            <input
              type="number"
              step="any"
              name="maxTemperature"
              value={draftFilters.maxTemperature}
              onChange={handleInputChange}
              placeholder="e.g. 120"
            />
          </label>

          <label className="field">
            <span>Min Pressure</span>
            <input
              type="number"
              step="any"
              name="minPressure"
              value={draftFilters.minPressure}
              onChange={handleInputChange}
              placeholder="e.g. 90"
            />
          </label>

          <label className="field">
            <span>Max Pressure</span>
            <input
              type="number"
              step="any"
              name="maxPressure"
              value={draftFilters.maxPressure}
              onChange={handleInputChange}
              placeholder="e.g. 120"
            />
          </label>

          <label className="field">
            <span>Min Vibration</span>
            <input
              type="number"
              step="any"
              name="minVibration"
              value={draftFilters.minVibration}
              onChange={handleInputChange}
              placeholder="e.g. 0.01"
            />
          </label>

          <label className="field">
            <span>Max Vibration</span>
            <input
              type="number"
              step="any"
              name="maxVibration"
              value={draftFilters.maxVibration}
              onChange={handleInputChange}
              placeholder="e.g. 1.0"
            />
          </label>

          <label className="field">
            <span>Sort Order</span>
            <select name="sort" value={draftFilters.sort} onChange={handleInputChange}>
              <option value="desc">Newest First</option>
              <option value="asc">Oldest First</option>
            </select>
          </label>

          <label className="field">
            <span>Page Size</span>
            <select name="limit" value={draftFilters.limit} onChange={handleInputChange}>
              <option value="10">10</option>
              <option value="25">25</option>
              <option value="50">50</option>
              <option value="100">100</option>
            </select>
          </label>

          <div className="filter-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={loading}>
              <Filter size={14} />
              Apply Filters
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleReset} disabled={loading}>
              <RotateCcw size={14} />
              Reset
            </button>
          </div>
        </form>
      </section>

      <ErrorBanner
        message={error}
        details={errorDetails}
        onRetry={() => loadTelemetry(page, appliedFilters)}
      />

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Telemetry Records</h2>
            <p className="panel-subtitle">
              {pagination ? `${pagination.total} matching reading(s)` : 'Historical & real-time device measurements'}
            </p>
          </div>
        </div>

        {loading ? (
          <LoadingState message="Fetching telemetry records..." />
        ) : records.length === 0 ? (
          <EmptyState
            title="No telemetry records match your query"
            description="Adjust your filters or ingest telemetry via POST /api/telemetry or Socket.IO."
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Timestamp</th>
                    <th>Device ID</th>
                    <th>Device Type</th>
                    <th>Location</th>
                    <th className="num">Temperature (°C)</th>
                    <th className="num">Pressure</th>
                    <th className="num">Vibration</th>
                  </tr>
                </thead>
                <tbody>
                  {records.map((rec, idx) => (
                    <tr key={rec._id || rec.id || `${rec.metadata?.deviceId}-${rec.timestamp}-${idx}`}>
                      <td className="cell-muted">{formatDateTime(rec.timestamp)}</td>
                      <td className="cell-strong">{rec.metadata?.deviceId || '—'}</td>
                      <td>{rec.metadata?.deviceType || '—'}</td>
                      <td>{rec.metadata?.location || '—'}</td>
                      <td className="num">{formatMetric(rec.temperature, 2)}</td>
                      <td className="num">{formatMetric(rec.pressure, 2)}</td>
                      <td className="num">{formatMetric(rec.vibration, 4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <Pagination
              pagination={pagination}
              onPageChange={(nextPage) => setPage(nextPage)}
              disabled={loading}
            />
          </>
        )}
      </section>
    </div>
  );
}
