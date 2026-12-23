import React, { useEffect, useState } from 'react';
import { AlertCircle, Check, Trash2, X } from 'lucide-react';
import {
  ACTION_SEVERITIES,
  TELEMETRY_FIELDS,
  getNodeMeta,
  isFiniteConfigNumber
} from '../../utils/ruleGraph';

const toDraftState = (node) => {
  const cfg = node?.data?.config || {};
  const meta = getNodeMeta(node?.type);

  return {
    label: node?.data?.label || meta.defaultLabel,
    field: cfg.field !== undefined ? String(cfg.field) : node?.type === 'source' ? '' : 'temperature',
    factor: cfg.factor !== undefined && cfg.factor !== null ? String(cfg.factor) : '1',
    minimum: cfg.minimum !== undefined && cfg.minimum !== null ? String(cfg.minimum) : '',
    maximum: cfg.maximum !== undefined && cfg.maximum !== null ? String(cfg.maximum) : '',
    threshold: cfg.threshold !== undefined && cfg.threshold !== null ? String(cfg.threshold) : '',
    severity: ACTION_SEVERITIES.includes(cfg.severity) ? cfg.severity : 'warning',
    message: cfg.message !== undefined ? String(cfg.message) : ''
  };
};

export function NodeConfigPanel({
  node,
  disabled,
  onSave,
  onCancel,
  onDelete
}) {
  const [draft, setDraft] = useState(() => (node ? toDraftState(node) : null));
  const [errors, setErrors] = useState({});

  useEffect(() => {
    if (node) {
      setDraft(toDraftState(node));
      setErrors({});
    } else {
      setDraft(null);
      setErrors({});
    }
  }, [node]);

  if (!node || !draft) {
    return (
      <div className="node-config-empty">
        <p className="rule-sidebar-title">Node Configuration</p>
        <p className="rule-sidebar-hint">
          Select any node on the canvas to inspect or edit its parameters.
        </p>
      </div>
    );
  }

  const meta = getNodeMeta(node.type);
  const baseline = toDraftState(node);
  const hasPendingEdits =
    draft.label !== baseline.label ||
    draft.field !== baseline.field ||
    draft.factor !== baseline.factor ||
    draft.minimum !== baseline.minimum ||
    draft.maximum !== baseline.maximum ||
    draft.threshold !== baseline.threshold ||
    draft.severity !== baseline.severity ||
    draft.message !== baseline.message;

  // Include current field if a loaded rule uses a custom field name
  const fieldOptions =
    draft.field && !TELEMETRY_FIELDS.includes(draft.field)
      ? [draft.field, ...TELEMETRY_FIELDS]
      : TELEMETRY_FIELDS;

  const validateDraft = () => {
    const nextErrors = {};

    if (node.type !== 'source') {
      if (!draft.field.trim()) {
        nextErrors.field = 'Telemetry field is required.';
      }
    }

    if (node.type === 'math') {
      if (draft.factor.trim() !== '' && !isFiniteConfigNumber(draft.factor.trim())) {
        nextErrors.factor = 'Factor must be a finite number (e.g. 1.05).';
      }
    }

    if (node.type === 'filter') {
      const hasMin = draft.minimum.trim() !== '';
      const hasMax = draft.maximum.trim() !== '';

      if (hasMin && !isFiniteConfigNumber(draft.minimum.trim())) {
        nextErrors.minimum = 'Minimum must be a finite number.';
      }
      if (hasMax && !isFiniteConfigNumber(draft.maximum.trim())) {
        nextErrors.maximum = 'Maximum must be a finite number.';
      }
      if (
        hasMin &&
        hasMax &&
        isFiniteConfigNumber(draft.minimum.trim()) &&
        isFiniteConfigNumber(draft.maximum.trim())
      ) {
        if (Number(draft.minimum.trim()) > Number(draft.maximum.trim())) {
          nextErrors.range = 'Minimum cannot be greater than Maximum.';
        }
      }
    }

    if (node.type === 'action') {
      if (draft.threshold.trim() !== '' && !isFiniteConfigNumber(draft.threshold.trim())) {
        nextErrors.threshold = 'Threshold must be a finite number.';
      }
      if (!ACTION_SEVERITIES.includes(draft.severity)) {
        nextErrors.severity = 'Severity must be info, warning, or critical.';
      }
    }

    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    if (disabled) return;
    if (!validateDraft()) return;

    const cleanLabel = draft.label.trim() || meta.defaultLabel;
    let nextConfig = {};

    if (node.type === 'source') {
      if (draft.field.trim()) {
        nextConfig = { field: draft.field.trim() };
      }
    } else if (node.type === 'math') {
      nextConfig = {
        field: draft.field.trim(),
        factor: draft.factor.trim() === '' ? 1 : Number(draft.factor.trim())
      };
    } else if (node.type === 'filter') {
      nextConfig = { field: draft.field.trim() };
      if (draft.minimum.trim() !== '') {
        nextConfig.minimum = Number(draft.minimum.trim());
      }
      if (draft.maximum.trim() !== '') {
        nextConfig.maximum = Number(draft.maximum.trim());
      }
    } else if (node.type === 'action') {
      nextConfig = {
        field: draft.field.trim(),
        severity: draft.severity
      };
      if (draft.threshold.trim() !== '') {
        nextConfig.threshold = Number(draft.threshold.trim());
      }
      if (draft.message.trim() !== '') {
        nextConfig.message = draft.message.trim();
      }
    }

    onSave(node.id, {
      label: cleanLabel,
      config: nextConfig
    });
  };

  const handleCancel = () => {
    setDraft(toDraftState(node));
    setErrors({});
    onCancel?.();
  };

  return (
    <form className="node-config-form" onSubmit={handleSubmit} noValidate>
      <div className="node-config-header">
        <div>
          <span className={`badge badge-${node.type === 'action' ? 'critical' : node.type === 'filter' ? 'warning' : 'info'}`}>
            {meta.title}
          </span>
          <h3 className="rule-sidebar-title" style={{ marginTop: 6 }}>
            Configure Node
          </h3>
          <div className="cell-muted">ID: {node.id}</div>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          onClick={handleCancel}
          aria-label="Close configuration"
        >
          <X size={15} />
        </button>
      </div>

      {disabled && (
        <div className="config-lock-notice">
          <AlertCircle size={14} />
          <span>Active rules are read-only. Deactivate the rule to edit nodes.</span>
        </div>
      )}

      <label className="field">
        <span>Display Label</span>
        <input
          type="text"
          value={draft.label}
          disabled={disabled}
          onChange={(e) => setDraft((prev) => ({ ...prev, label: e.target.value }))}
          placeholder={meta.defaultLabel}
        />
      </label>

      {node.type === 'source' && (
        <label className="field">
          <span>Telemetry Field Focus (Optional)</span>
          <select
            value={draft.field}
            disabled={disabled}
            onChange={(e) => setDraft((prev) => ({ ...prev, field: e.target.value }))}
          >
            <option value="">All telemetry fields</option>
            {fieldOptions.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
          <small className="field-help">
            Streams persisted telemetry records into connected nodes.
          </small>
        </label>
      )}

      {node.type !== 'source' && (
        <label className="field">
          <span>Telemetry Field *</span>
          <select
            value={draft.field}
            disabled={disabled}
            onChange={(e) => setDraft((prev) => ({ ...prev, field: e.target.value }))}
          >
            <option value="">Select field...</option>
            {fieldOptions.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
          {errors.field && <span className="field-error">{errors.field}</span>}
        </label>
      )}

      {node.type === 'math' && (
        <label className="field">
          <span>Scale Factor</span>
          <input
            type="number"
            step="any"
            value={draft.factor}
            disabled={disabled}
            onChange={(e) => setDraft((prev) => ({ ...prev, factor: e.target.value }))}
            placeholder="1"
          />
          <small className="field-help">
            Multiplies the selected field by this finite factor (defaults to 1).
          </small>
          {errors.factor && <span className="field-error">{errors.factor}</span>}
        </label>
      )}

      {node.type === 'filter' && (
        <>
          <div className="config-two-col">
            <label className="field">
              <span>Minimum</span>
              <input
                type="number"
                step="any"
                value={draft.minimum}
                disabled={disabled}
                onChange={(e) => setDraft((prev) => ({ ...prev, minimum: e.target.value }))}
                placeholder="-∞"
              />
              {errors.minimum && <span className="field-error">{errors.minimum}</span>}
            </label>

            <label className="field">
              <span>Maximum</span>
              <input
                type="number"
                step="any"
                value={draft.maximum}
                disabled={disabled}
                onChange={(e) => setDraft((prev) => ({ ...prev, maximum: e.target.value }))}
                placeholder="+∞"
              />
              {errors.maximum && <span className="field-error">{errors.maximum}</span>}
            </label>
          </div>
          {errors.range && <span className="field-error">{errors.range}</span>}
          <small className="field-help">
            Passes records where Minimum ≤ field ≤ Maximum. Leave blank for unbounded side.
          </small>
        </>
      )}

      {node.type === 'action' && (
        <>
          <label className="field">
            <span>Threshold (≥)</span>
            <input
              type="number"
              step="any"
              value={draft.threshold}
              disabled={disabled}
              onChange={(e) => setDraft((prev) => ({ ...prev, threshold: e.target.value }))}
              placeholder="e.g. 85 (blank = always trigger)"
            />
            {errors.threshold && <span className="field-error">{errors.threshold}</span>}
          </label>

          <label className="field">
            <span>Alert Severity</span>
            <select
              value={draft.severity}
              disabled={disabled}
              onChange={(e) => setDraft((prev) => ({ ...prev, severity: e.target.value }))}
            >
              <option value="info">info</option>
              <option value="warning">warning</option>
              <option value="critical">critical</option>
            </select>
            {errors.severity && <span className="field-error">{errors.severity}</span>}
          </label>

          <label className="field">
            <span>Alert Message</span>
            <input
              type="text"
              value={draft.message}
              disabled={disabled}
              onChange={(e) => setDraft((prev) => ({ ...prev, message: e.target.value }))}
              placeholder="Threshold exceeded"
            />
          </label>
        </>
      )}

      {!disabled && hasPendingEdits && (
        <div className="config-lock-notice" role="status">
          <AlertCircle size={14} />
          <span>Unsaved node edits. Click &ldquo;Save Node&rdquo; to apply to the graph.</span>
        </div>
      )}

      {!disabled && (
        <div className="node-config-actions">
          <button type="submit" className="btn btn-primary btn-sm">
            <Check size={14} />
            Save Node
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={handleCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-danger-outline btn-sm"
            onClick={() => onDelete(node.id)}
            style={{ marginLeft: 'auto' }}
            title="Remove node from canvas"
          >
            <Trash2 size={14} />
          </button>
        </div>
      )}
    </form>
  );
}
