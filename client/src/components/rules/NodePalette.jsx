import React from 'react';
import { BellRing, Calculator, Plus, Radio, SlidersHorizontal } from 'lucide-react';
import { NODE_CATALOG } from '../../utils/ruleGraph';

const ICON_MAP = {
  source: Radio,
  math: Calculator,
  filter: SlidersHorizontal,
  action: BellRing
};

export function NodePalette({ disabled, onAddNode }) {
  const handleDragStart = (event, nodeType) => {
    if (disabled) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.setData('application/nexusflow-node-type', nodeType);
    event.dataTransfer.effectAllowed = 'move';
  };

  return (
    <div className="rule-palette">
      <div className="rule-palette-header">
        <h3 className="rule-sidebar-title">Node Palette</h3>
        <p className="rule-sidebar-hint">
          {disabled
            ? 'Deactivate rule to add or edit nodes.'
            : 'Drag onto canvas or click + to add.'}
        </p>
      </div>

      <div className="rule-palette-list">
        {NODE_CATALOG.map((item) => {
          const Icon = ICON_MAP[item.type] || Radio;
          return (
            <div
              key={item.type}
              className={`palette-node-card palette-node-${item.type} ${disabled ? 'palette-disabled' : ''}`}
              draggable={!disabled}
              onDragStart={(e) => handleDragStart(e, item.type)}
            >
              <div className="palette-node-icon">
                <Icon size={16} />
              </div>
              <div className="palette-node-meta">
                <div className="palette-node-title">{item.title}</div>
                <div className="palette-node-sub">{item.subtitle}</div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                disabled={disabled}
                onClick={() => onAddNode(item.type)}
                title={`Add ${item.title} node`}
                aria-label={`Add ${item.title} node`}
              >
                <Plus size={13} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
