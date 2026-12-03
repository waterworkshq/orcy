import React from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { DashboardCharts } from '../components/dashboard/DashboardCharts.js';
import { PredictionSection } from '../components/dashboard/PredictionSection.js';
import { Button } from '../components/ui/Button.js';
import { Card, CardContent, CardHeader } from '../components/ui/Card.js';
import { LayoutGrid, ArrowLeft, Loader2 } from 'lucide-react';
import { useDashboardStats, useHabitatPredictions, useHabitatBurndown } from '../lib/useHabitatData.js';
import { z } from 'zod';

const habitatIdSchema = z.string().uuid();

export function DashboardPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const habitatId = searchParams.get('habitatId');

  if (habitatId !== null && !habitatIdSchema.safeParse(habitatId).success) {
    return (
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <Card>
          <CardContent className="py-12 text-center">
            <p role="alert">Invalid Habitat ID in the dashboard link.</p>
            <Button className="mt-4" onClick={() => setSearchParams((prev) => {
              const next = new URLSearchParams(prev);
              next.delete('habitatId');
              return next;
            })}>View all Habitats</Button>
          </CardContent>
        </Card>
      </main>
    );
  }

  return <ScopedDashboardPage />;
}

function ScopedDashboardPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedPeriod = searchParams.get('period');
  const period = requestedPeriod === '7d' || requestedPeriod === '90d' ? requestedPeriod : '30d';
  const habitatId = searchParams.get('habitatId') || undefined;

  const { data: stats, isLoading: loading, error: statsError } = useDashboardStats(habitatId, period);
  const predictionsQuery = useHabitatPredictions(habitatId);
  const burndownQuery = useHabitatBurndown(habitatId, period === '7d' ? 7 : period === '90d' ? 90 : 30);
  const { data: predictions } = predictionsQuery;
  const { data: burndown } = burndownQuery;
  const failedPredictiveQueries = [predictionsQuery, burndownQuery].filter((query) => query.isError);
  const retryablePredictiveQueries = failedPredictiveQueries.filter((query) => !query.isFetching);

  const retryPredictiveAnalytics = () => {
    for (const query of retryablePredictiveQueries) void query.refetch();
  };

  const error = statsError ? (statsError as Error).message : null;

  const handlePeriodChange = (value: string) => {
    setSearchParams((prev) => {
      prev.set('period', value);
      return prev;
    });
  };

  return (
    <div className="min-h-screen bg-surface">
      <header className="bg-surface-container border-b border-outline-variant/30 sticky top-0 z-10">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-4">
              <Link to="/">
                <Button variant="ghost" size="sm">
                  <ArrowLeft className="h-4 w-4 mr-2" />
                  Back
                </Button>
              </Link>
              <div className="flex items-center gap-2">
                <LayoutGrid className="h-6 w-6 text-primary" />
                <h1 className="text-xl font-bold text-on-surface">Dashboard</h1>
              </div>
            </div>
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-2">
                <span className="text-sm text-on-surface-variant">Period:</span>
                <select
                  value={period}
                  onChange={(e) => handlePeriodChange(e.target.value)}
                  className="px-3 py-1.5 border border-outline-variant rounded-md bg-surface-container text-on-surface text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                >
                  <option value="7d">7 days</option>
                  <option value="30d">30 days</option>
                  <option value="90d">90 days</option>
                </select>
              </div>
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {loading && (
          <div className="flex items-center justify-center py-20">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
            <span className="ml-3 text-on-surface-variant">Loading dashboard...</span>
          </div>
        )}

        {error && (
          <Card>
            <CardContent className="py-12">
              <div className="text-center text-error">{error}</div>
            </CardContent>
          </Card>
        )}

        {!loading && !error && stats && (
          <DashboardCharts stats={stats} period={period} habitatId={habitatId} />
        )}

        {!loading && !error && habitatId && (
          <div className="mt-8">
            {predictions && burndown && failedPredictiveQueries.length === 0 ? (
              <PredictionSection predictions={predictions} burndown={burndown} />
            ) : (
              <Card>
                <CardHeader>
                  <h2 className="text-lg font-semibold text-on-surface">Predictive Analytics</h2>
                </CardHeader>
                <CardContent>
                  {retryablePredictiveQueries.length > 0 ? (
                    <div className="space-y-3">
                      <p role="alert" className="text-sm text-error">Could not load predictive analytics.</p>
                      <Button type="button" variant="outline" size="sm" onClick={retryPredictiveAnalytics}>
                        Retry predictive analytics
                      </Button>
                    </div>
                  ) : (
                    <p role="status" className="flex items-center gap-2 text-sm text-on-surface-variant">
                      <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                      Loading predictive analytics...
                    </p>
                  )}
                </CardContent>
              </Card>
            )}
          </div>
        )}

        {!loading && !error && !stats && (
          <Card>
            <CardContent className="py-12">
              <div className="text-center text-on-surface-variant">
                No dashboard data available. Start by creating some tasks and having agents work on them.
              </div>
            </CardContent>
          </Card>
        )}
      </main>
    </div>
  );
}
