
// Shared by the Subscription page and the signup form.
export const plans = [
  {
    name: "Free",
    price: "$0",
    description: "For personal use",
    features: ["Access to all estimators", "Save up to 3 projects", "Basic support"],
  },
  {
    name: "Pro",
    price: "$29/mo",
    description: "For contractors & professionals",
    features: ["Unlimited projects", "Export to PDF/Excel", "Priority support", "Client management"],
    popular: true,
  },
  {
    name: "Enterprise",
    price: "Custom",
    description: "For large construction firms",
    features: ["Custom integrations", "Dedicated account manager", "White-label reports", "API access"],
  },
];

// Plans that can be picked at signup. Enterprise has no listed price.
export const signupPlans = plans.filter((plan) => plan.price !== "Custom");