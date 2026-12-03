// 30 fixed prompts. Frozen on purpose: results are only comparable across runs
// and arms if the inputs never change. Disjoint from the few-shot examples in
// catalog.js (hike packing, music-player settings, website migration).
// Phrasing varies on purpose -- terse, chatty, vague -- since users do.

export const PROMPTS = [
  // trip / plans
  { id: "trip-kyoto", kind: "trip plan", text: "plan a 4 day trip to Kyoto" },
  { id: "trip-roadtrip", kind: "trip plan", text: "I'm driving from Mumbai to Goa this weekend, help me get ready" },
  { id: "study-plan", kind: "plan", text: "I have an organic chemistry exam in two weeks, make me a study plan" },
  { id: "wedding", kind: "plan", text: "we're planning a small wedding for 60 people" },
  // todo / checklists
  { id: "todo-home", kind: "todo list", text: "todo list for moving into a new apartment" },
  { id: "todo-launch", kind: "todo list", text: "things to do before launching my side project" },
  { id: "onboarding", kind: "checklist", text: "onboarding checklist for a new engineer" },
  { id: "groceries", kind: "checklist", text: "weekly groceries for a vegetarian family of four" },
  // settings panels
  { id: "settings-notif", kind: "settings panel", text: "notification settings for a chat app" },
  { id: "settings-game", kind: "settings panel", text: "graphics settings for a racing game" },
  { id: "settings-thermo", kind: "settings panel", text: "controls for a smart thermostat" },
  { id: "settings-editor", kind: "settings panel", text: "a preferences panel for a code editor" },
  { id: "settings-camera", kind: "settings panel", text: "camera app manual controls" },
  // recipes
  { id: "recipe-pasta", kind: "recipe", text: "recipe for a quick weeknight pasta" },
  { id: "recipe-biryani", kind: "recipe", text: "how do I make chicken biryani" },
  { id: "recipe-smoothie", kind: "recipe", text: "a smoothie I can make with bananas and spinach" },
  // status reports
  { id: "status-sprint", kind: "status report", text: "status report for sprint 14, we're mostly done" },
  { id: "status-outage", kind: "status report", text: "incident report: the payments API was down for 20 minutes" },
  { id: "status-q3", kind: "status report", text: "Q3 sales are up 12%, summarize where we are against target" },
  { id: "status-build", kind: "status report", text: "CI is red, two flaky tests and one real failure" },
  // trackers / forms / comparisons
  { id: "habit", kind: "tracker", text: "track my daily habits: water, reading and a walk" },
  { id: "workout", kind: "tracker", text: "log today's workout, I did chest and triceps" },
  { id: "budget", kind: "tracker", text: "monthly budget for a student with 25k income" },
  { id: "survey", kind: "form", text: "a short feedback survey for my cafe" },
  { id: "rsvp", kind: "form", text: "RSVP form for a birthday party" },
  { id: "order", kind: "form", text: "order form for a pizza place" },
  { id: "compare-phones", kind: "comparison", text: "compare two phones: pixel 8 and iphone 15" },
  { id: "meeting", kind: "agenda", text: "agenda for a 30 minute product review meeting" },
  { id: "bug", kind: "triage", text: "triage this bug: app crashes when I rotate the screen" },
  { id: "language", kind: "lesson", text: "a beginner Spanish lesson on greetings" },
];

export const QUICK = PROMPTS.filter((_, i) => i % 3 === 0); // 10 prompts for smoke runs

// A second frozen set that needs the v2 elements (forms, data, code, ranking...).
// Kept separate so the original 30 stay comparable across the v1 -> v2 change.
export const RICH_PROMPTS = [
  { id: "r-contact", kind: "form", text: "contact form for my freelance design studio" },
  { id: "r-dentist", kind: "form", text: "book a dentist appointment" },
  { id: "r-theme", kind: "picker", text: "pick a color theme for my blog" },
  { id: "r-rate", kind: "rating", text: "rate the restaurant I ate at last night" },
  { id: "r-laptops", kind: "table", text: "compare three laptops by price, battery and weight" },
  { id: "r-server", kind: "stats", text: "server health overview with uptime and error rate" },
  { id: "r-python", kind: "code", text: "explain how a for loop works in python" },
  { id: "r-rank", kind: "sortable", text: "rank my top programming languages to learn" },
  { id: "r-tree", kind: "tree", text: "project folder structure for a web app" },
  { id: "r-sleep", kind: "tracker", text: "sleep tracker for this week" },
  { id: "r-news", kind: "form", text: "newsletter signup preferences" },
  { id: "r-deploy", kind: "status", text: "deploy pipeline status, tests are still running" },
  { id: "r-bday", kind: "form", text: "set up a birthday reminder for my sister" },
  { id: "r-tcp", kind: "compare", text: "difference between tcp and udp" },
  { id: "r-invoice", kind: "data", text: "invoice details for client Acme, 3 line items" },
  { id: "r-pizza", kind: "form", text: "choose a pizza size and toppings" },
  { id: "r-meals", kind: "table", text: "weekly meal plan for monday to friday" },
  { id: "r-429", kind: "help", text: "my api returns 429 too many requests, what should I do" },
  { id: "r-heat", kind: "settings", text: "thermostat schedule for winter" },
  { id: "r-workshop", kind: "form", text: "feedback form for a workshop I ran" },
];

// A third frozen set for the visualisations (charts, distributions, graphs, flow).
// Topics avoid the few-shot examples (website visits, greenhouse sensors, checkout service).
export const VIZ_PROMPTS = [
  { id: "v-sincos", kind: "chart", text: "plot sine and cosine from 0 to 6" },
  { id: "v-loss", kind: "chart", text: "show the loss curve of my model training over 10 epochs" },
  { id: "v-growth", kind: "chart", text: "how has my savings account grown over the last 8 months" },
  { id: "v-classify", kind: "scatter", text: "scatter plot of two classes of flowers with a dividing line" },
  { id: "v-sales", kind: "bars", text: "monthly sales as a bar chart for the first half of the year" },
  { id: "v-votes", kind: "bars", text: "bar chart of votes per candidate in our club election" },
  { id: "v-scores", kind: "boxplot", text: "distribution of exam scores for three classes" },
  { id: "v-commute", kind: "boxplot", text: "commute times by transport mode with quartiles" },
  { id: "v-weather", kind: "band", text: "daily temperature this week with the uncertainty range" },
  { id: "v-corr", kind: "heatmap", text: "correlation between height, weight, age and income" },
  { id: "v-confusion", kind: "heatmap", text: "confusion matrix for a three class classifier" },
  { id: "v-incident", kind: "timeline", text: "timeline of an outage: detection, mitigation and recovery phases" },
  { id: "v-servers", kind: "timeline", text: "which of my 3 servers were up or down over 24 hours" },
  { id: "v-org", kind: "graph", text: "org chart of a startup with a ceo, two leads and four engineers" },
  { id: "v-deps", kind: "graph", text: "dependency graph of a small web app: frontend, api, cache, database" },
  { id: "v-markov", kind: "graph", text: "markov chain for a traffic light with transition probabilities" },
  { id: "v-social", kind: "graph", text: "network of friendships among five people" },
  { id: "v-login", kind: "cfg", text: "control flow of a function that validates a password" },
  { id: "v-retry", kind: "cfg", text: "flowchart for retrying a network request three times" },
  { id: "v-share", kind: "bubbles", text: "market share of the top browsers" },
];
