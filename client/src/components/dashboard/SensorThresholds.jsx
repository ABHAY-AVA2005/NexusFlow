import React, { useState } from 'react';

export default function SensorThresholds({ thresholds, onSave, onClose }) {
  const [localThresholds, setLocalThresholds] = useState(thresholds);

  const handleChange = (sensorId, field, value) => {
    setLocalThresholds((prev) => ({
      ...prev,
      [sensorId]: {
        ...prev[sensorId],
        [field]: Number(value),
      },
    }));
  };

  const handleSave = () => {
    onSave(localThresholds);
    onClose();
  };

  return (
    <div
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        width: '100vw',
        height: '100vh',
        background: 'rgba(7, 17, 31, 0.8)',
        backdropFilter: 'blur(4px)',
        zIndex: 10000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <div
        style={{
          background: '#0d1b2a',
          border: '1px solid #38bdf844',
          borderRadius: '12px',
          padding: '24px',
          width: '90%',
          maxWidth: '520px',
          color: '#e0e1dd',
          boxShadow: '0 12px 40px rgba(0,0,0,0.6)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.2rem', color: '#f8fafc' }}>⚙️ Sensor Threshold Calibration</h3>
            <span style={{ fontSize: '0.75rem', color: '#64748b' }}>Configure custom safety trigger limits per node</span>
          </div>
          <button
            onClick={onClose}
            style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: '1.1rem', cursor: 'pointer' }}
          >
            ✕
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', marginBottom: '20px' }}>
          {Object.keys(localThresholds).map((id) => (
            <div
              key={id}
              style={{
                background: '#1b263b',
                padding: '12px 16px',
                borderRadius: '8px',
                border: '1px solid #334155',
              }}
            >
              <div style={{ fontWeight: '600', color: '#38bdf8', fontSize: '0.85rem', marginBottom: '8px' }}>
                {id.toUpperCase()}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label style={{ fontSize: '0.7rem', color: '#94a3b8', display: 'block', marginBottom: '4px' }}>
                    Max Temp (°C)
                  </label>
                  <input
                    type="number"
                    value={localThresholds[id].maxTemp}
                    onChange={(e) => handleChange(id, 'maxTemp', e.target.value)}
                    style={{
                      width: '100%',
                      background: '#07111f',
                      border: '1px solid #475569',
                      borderRadius: '4px',
                      color: '#fff',
                      padding: '6px 8px',
                      fontSize: '0.85rem',
                    }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.7rem', color: '#94a3b8', display: 'block', marginBottom: '4px' }}>
                    Max Vibration (mm/s)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    value={localThresholds[id].maxVib}
                    onChange={(e) => handleChange(id, 'maxVib', e.target.value)}
                    style={{
                      width: '100%',
                      background: '#07111f',
                      border: '1px solid #475569',
                      borderRadius: '4px',
                      color: '#fff',
                      padding: '6px 8px',
                      fontSize: '0.85rem',
                    }}
                  />
                </div>
              </div>
            </div>
          ))}
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
          <button
            onClick={onClose}
            style={{
              background: 'transparent',
              border: '1px solid #475569',
              color: '#94a3b8',
              borderRadius: '6px',
              padding: '6px 14px',
              fontSize: '0.85rem',
              cursor: 'pointer',
            }}
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            style={{
              background: '#38bdf8',
              border: 'none',
              color: '#07111f',
              borderRadius: '6px',
              padding: '6px 16px',
              fontSize: '0.85rem',
              fontWeight: '600',
              cursor: 'pointer',
            }}
          >
            Save Calibration
          </button>
        </div>
      </div>
    </div>
  );
}