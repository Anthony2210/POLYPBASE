export default function Metric({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <span className="metric">
      <small>{label}</small>
      <strong>{value}</strong>
    </span>
  );
}
