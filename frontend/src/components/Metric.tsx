export default function Metric({
  label,
  value,
  className,
}: {
  label: string;
  value: string;
  className?: string;
}) {
  return (
    <span className={className ? `metric ${className}` : 'metric'}>
      <small>{label}</small>
      <strong>{value}</strong>
    </span>
  );
}
