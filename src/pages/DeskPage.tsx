import { useNavigate, useParams } from 'react-router-dom';
import VolatilityPuts from '../components/VolatilityPuts';

export default function DeskPage() {
  const { symbol } = useParams();
  const navigate = useNavigate();

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      <VolatilityPuts
        symbol={symbol}
        onSymbolChange={(s) => navigate('/desk/' + s, { replace: true })}
      />
    </div>
  );
}
