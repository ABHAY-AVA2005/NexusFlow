import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export function Pagination({ pagination, onPageChange, disabled = false }) {
  if (!pagination) return null;
  const { page = 1, totalPages = 0, total = 0, limit = 20, hasPrevPage, hasNextPage } = pagination;

  const startItem = total === 0 ? 0 : (page - 1) * limit + 1;
  const endItem = Math.min(page * limit, total);

  return (
    <div className="pagination-bar">
      <div className="pagination-summary">
        Showing <strong>{startItem}</strong>–<strong>{endItem}</strong> of <strong>{total}</strong> records
      </div>
      <div className="pagination-controls">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => onPageChange(page - 1)}
          disabled={disabled || !hasPrevPage || page <= 1}
        >
          <ChevronLeft size={15} />
          Previous
        </button>
        <span className="pagination-page">
          Page {totalPages === 0 ? 0 : page} of {totalPages}
        </span>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => onPageChange(page + 1)}
          disabled={disabled || !hasNextPage}
        >
          Next
          <ChevronRight size={15} />
        </button>
      </div>
    </div>
  );
}
