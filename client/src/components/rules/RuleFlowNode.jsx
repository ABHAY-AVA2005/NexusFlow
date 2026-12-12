import React from 'react';
import { Handle, Position } from '@xyflow/react';
import { BellRing, Calculator, Pencil, Radio, SlidersHorizontal, Trash2 } from 'lucide-react';
import { getNodeMeta, summarizeNodeConfig, validateNodeConfig } from '../../utils/ruleGraph';

const ICON_MAP = {
  source: Radio,
  math: Calculator,
  filter: SlidersHorizontal,
  action: BellRing
};

export function RuleFlowNode({ id, type, data, selected }) {
  const meta = getNodeMeta(type);
  const Icon = ICON_MAP[type] || Radio;
  const config = data?.config || {};
  const label = data?.label || meta.defaultLabel;
  const summary = summarizeNodeConfig(type, config);
  const configErrors = validateNodeConfig(id, type, config);
  const isReadOnly = Boolean(data?.readOnly);

  return (
    <div
      className={`rf-rule-node rf-node-${type} ${selected ? 'rf-node-selected' : ''} ${
        configErrors.length > 0 ? 'rf-node-invalid' : ''
      }`}
    >
      {type !== 'source' && (
        <Handle
          type="target"
          position={Position.Left}
          className="rf-handle"
          title="Incoming telemetry"
        />
      )}

      <div className="rf-node-header">
        <div className="rf-node-type-pill">
          <Icon size={13} />
          <span>{meta.title}</span>
        </div>

        {!isReadOnly && (
          <div className="rf-node-actions">
            <button
              type="button"
              className="rf-node-icon-btn nodrag"
              title="Configure node"
              aria-label={`Configure ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                data?.onSelectEdit?.(id);
              }}
            >
              <Pencil size={12} />
            </button>
            <button
              type="button"
              className="rf-node-icon-btn rf-node-icon-btn-danger nodrag"
              title="Delete node"
              aria-label={`Delete ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                data?.onDeleteNode?.(id);
              }}
            >
              <Trash2 size={12} />
            </button>
          </div>
        )}
      </div>

      <div className="rf-node-body">
        <div className="rf-node-label">{label}</div>
        <div className="rf-node-summary">{summary}</div>
        <div className="rf-node-id">ID: {id}</div>
        {configErrors.length > 0 && (
          <div className="rf-node-error-tag">{configErrors[0]}</div>
        )}
      </div>

      {type !== 'action' && (
        <Handle
          type="source"
          position={Position.Right}
          className="rf-handle"
          title="Outgoing telemetry"
        />
      )}
    </div>
  );
}
