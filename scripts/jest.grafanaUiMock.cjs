const React = require('react');

const InlineField = ({ label, children }) =>
  React.createElement('div', { 'data-label': label }, React.createElement('label', null, label), children);

const InlineFieldRow = ({ children }) => React.createElement('div', null, children);

const Input = ({ value, onChange, placeholder, type }) =>
  React.createElement('input', { value: value ?? '', onChange, placeholder, type: type || 'text' });

const Select = ({ options = [], value, onChange }) =>
  React.createElement(
    'select',
    {
      value: typeof value === 'object' ? value?.value : value ?? '',
      onChange: (e) => onChange && onChange({ value: e.target.value, label: e.target.value }),
    },
    options.map((o) =>
      React.createElement('option', { key: String(o.value), value: o.value }, o.label || String(o.value))
    )
  );

module.exports = {
  InlineField,
  InlineFieldRow,
  Input,
  Select,
};

