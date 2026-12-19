import { AuthProvider, useAuth } from "./auth";
import { Layout } from "./components/Layout";
import { Spinner } from "./components/ui";
import { LiveProvider } from "./live";
import { Alerts } from "./pages/Alerts";
import { InvestigationDetail, InvestigationList } from "./pages/Investigations";
import { IssueDetailPage, IssueList } from "./pages/Issues";
import { Integrations, Traffic } from "./pages/Traffic";
import { Login } from "./pages/Login";
import { MonitorDetailPage, MonitorForm, MonitorList } from "./pages/Monitors";
import { Overview } from "./pages/Overview";
import { Knowledge, ManualCompare } from "./pages/Tools";
import { Account, Users } from "./pages/Users";
import { useRoute } from "./router";

export default function App() {
  return (
    <AuthProvider>
      <Gate />
    </AuthProvider>
  );
}

function Gate() {
  const { user, loading } = useAuth();
  if (loading) return <div className="boot"><Spinner /></div>;
  if (!user) return <Login />;
  return (
    <LiveProvider>
      <Routes />
    </LiveProvider>
  );
}

function Routes() {
  const [section = "", id, action] = useRoute();
  const { user } = useAuth();
  const numericId = Number(id);
  const hasId = Number.isInteger(numericId) && numericId > 0;

  let page;
  switch (section) {
    case "":
      page = <Overview />;
      break;
    case "monitors":
      if (id === "new") page = <MonitorForm />;
      else if (hasId && action === "edit") page = <MonitorForm key={numericId} id={numericId} />;
      else if (hasId) page = <MonitorDetailPage id={numericId} />;
      else page = <MonitorList />;
      break;
    case "alerts":
      page = <Alerts />;
      break;
    case "issues":
      page = hasId ? <IssueDetailPage id={numericId} /> : <IssueList />;
      break;
    case "traffic":
      page = <Traffic />;
      break;
    case "integrations":
      page = user?.role === "admin" ? <Integrations /> : <NotFound />;
      break;
    case "investigations":
      page = hasId ? <InvestigationDetail id={numericId} /> : <InvestigationList />;
      break;
    case "knowledge":
      page = <Knowledge />;
      break;
    case "debug":
      page = <ManualCompare />;
      break;
    case "users":
      page = user?.role === "admin" ? <Users /> : <NotFound />;
      break;
    case "account":
      page = <Account />;
      break;
    default:
      page = <NotFound />;
  }

  return <Layout section={section}>{page}</Layout>;
}

function NotFound() {
  return (
    <div className="empty-state">
      <h3>Page not found</h3>
      <a href="#/">Go to overview</a>
    </div>
  );
}
