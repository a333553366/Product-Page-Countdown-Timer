import { useState, useEffect } from "react";
import { useSubmit, useLoaderData, useActionData, useNavigation } from "react-router";
import {
  authenticate,
  MONTHLY_PLAN,
  ANNUAL_PLAN,
} from "../shopify.server";

// 正式上线收费设为 false；若需在开发店测试订阅流程可临时改为 true
const IS_TEST_BILLING = false;

const THEME_PRESETS = [
  {
    name: "Crimson Flash Sale",
    badge: "Popular",
    bgColor: "#fff5f5",
    borderColor: "#feb2b2",
    textColor: "#1a202c",
    digitBgColor: "#e53e3e",
    digitTextColor: "#ffffff",
  },
  {
    name: "Midnight Luxury",
    badge: "Dark",
    bgColor: "#111827",
    borderColor: "#374151",
    textColor: "#f9fafb",
    digitBgColor: "#f59e0b",
    digitTextColor: "#111827",
  },
  {
    name: "Ocean Trust",
    badge: "Clean",
    bgColor: "#eff6ff",
    borderColor: "#bfdbfe",
    textColor: "#1e3a8a",
    digitBgColor: "#2563eb",
    digitTextColor: "#ffffff",
  },
];

const DEFAULT_SETTINGS = {
  heading: "FLASH DEAL: 10% OFF ENDS IN",
  urgencyNote: "10% discount is automatically applied at checkout before the timer runs out.",
  bgColor: "#fff5f5",
  borderColor: "#feb2b2",
  textColor: "#1a202c",
  digitBgColor: "#e53e3e",
  digitTextColor: "#ffffff",
  hours: "04",
  minutes: "30",
  discountPercent: 10,
  discountId: "",
  endsAt: "",
  active: false,
};

export const loader = async ({ request }) => {
  const { admin, billing } = await authenticate.admin(request);

  let hasActivePayment = false;
  let storeProducts = [];
  let settings = { ...DEFAULT_SETTINGS };

  // 1. 检查当前店铺订阅状态
  try {
    if (billing && typeof billing.check === "function") {
      const billingCheck = await billing.check({
        plans: [MONTHLY_PLAN, ANNUAL_PLAN],
        isTest: IS_TEST_BILLING,
      });
      hasActivePayment = Boolean(billingCheck?.hasActivePayment);
    }
  } catch (billingErr) {
    console.warn("Billing check bypassed:", billingErr?.message || billingErr);
  }

  // 2. 读取已保存的倒计时设置
  try {
    const metaResponse = await admin.graphql(`
      #graphql
      query getSavedTimerSettings {
        currentAppInstallation {
          metafield(namespace: "product_timer", key: "settings") {
            value
          }
        }
      }
    `);
    const metaJson = await metaResponse.json();
    const rawValue = metaJson?.data?.currentAppInstallation?.metafield?.value;
    if (rawValue) {
      settings = { ...settings, ...JSON.parse(rawValue) };
    }
  } catch (metaErr) {
    console.error("Failed to load metafield settings:", metaErr);
  }

  // 3. 加载店铺商品用于预览
  try {
    const prodResponse = await admin.graphql(`
      #graphql
      query getStoreProductsForPreview {
        products(first: 20, query: "gift_card:false") {
          nodes {
            id
            title
            isGiftCard
            featuredMedia {
              preview {
                image {
                  url
                }
              }
            }
            variants(first: 1) {
              nodes {
                price
              }
            }
          }
        }
      }
    `);
    const prodJson = await prodResponse.json();
    const nodes = (prodJson?.data?.products?.nodes || [])
      .filter((p) => !p.isGiftCard)
      .slice(0, 10);
    storeProducts = nodes.map((p) => ({
      id: p.id,
      title: p.title,
      price: p.variants?.nodes?.[0]?.price || "29.99",
      image: p.featuredMedia?.preview?.image?.url || null,
    }));
  } catch (prodErr) {
    console.error("Failed to load store products:", prodErr);
  }

  return { settings, storeProducts, hasActivePayment };
};

export const action = async ({ request }) => {
  const { admin, billing, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "save");

  // 1. 发起订阅请求（月付 $78 / 年付 $798）
  if (intent === "subscribe") {
    try {
      const planType = String(formData.get("planType") ?? "monthly");
      const selectedPlan = planType === "annual" ? ANNUAL_PLAN : MONTHLY_PLAN;
      const returnUrl = `https://${session.shop}/admin/apps/${process.env.SHOPIFY_API_KEY}`;

      await billing.request({
        session,
        plan: selectedPlan,
        isTest: IS_TEST_BILLING,
        returnUrl,
      });
    } catch (error) {
      if (error instanceof Response) {
        const redirectUrl =
          error.headers.get("X-Shopify-API-Request-Failure-Reauthorize-Url") ||
          error.headers.get("Location");

        if (redirectUrl) {
          return { confirmationUrl: redirectUrl };
        }
        throw error;
      }
      throw error;
    }
  }

  try {
    const appRes = await admin.graphql(`
      #graphql
      query getAppInstallationAndSettings {
        currentAppInstallation {
          id
          metafield(namespace: "product_timer", key: "settings") {
            value
          }
        }
      }
    `);
    const appData = await appRes.json();
    const ownerId = appData?.data?.currentAppInstallation?.id;
    const existingRaw = appData?.data?.currentAppInstallation?.metafield?.value;
    const existingSettings = existingRaw
      ? { ...DEFAULT_SETTINGS, ...JSON.parse(existingRaw) }
      : { ...DEFAULT_SETTINGS };

    if (!ownerId) {
      return { success: false, error: "Cannot find currentAppInstallation ID." };
    }

    // 2. 提前结束活动：删除自动折扣并关闭倒计时
    if (intent === "stop") {
      if (existingSettings.discountId) {
        try {
          await admin.graphql(
            `#graphql
            mutation deleteAutoDiscount($id: ID!) {
              discountAutomaticDelete(id: $id) {
                deletedAutomaticDiscountId
                userErrors {
                  field
                  message
                }
              }
            }`,
            { variables: { id: existingSettings.discountId } }
          );
        } catch (delErr) {
          console.error("Failed to delete automatic discount:", delErr);
        }
      }

      const stoppedPayload = {
        ...existingSettings,
        discountId: "",
        endsAt: "",
        active: false,
      };

      const stopRes = await admin.graphql(
        `#graphql
        mutation setProductTimerSettings($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields {
              id
              key
              value
            }
            userErrors {
              field
              message
            }
          }
        }`,
        {
          variables: {
            metafields: [
              {
                ownerId,
                namespace: "product_timer",
                key: "settings",
                type: "json",
                value: JSON.stringify(stoppedPayload),
              },
            ],
          },
        }
      );

      const stopJson = await stopRes.json();
      const stopErrors = stopJson?.data?.metafieldsSet?.userErrors || [];
      if (stopErrors.length > 0) {
        return {
          success: false,
          error: stopErrors.map((e) => e.message).join("; "),
        };
      }

      return { success: true, stopped: true, savedSettings: stoppedPayload };
    }

    // 3. 保存并启动倒计时 + 自动创建/更新 10% OFF 自动折扣
    const hoursNum = Math.max(0, Math.min(99, parseInt(String(formData.get("hours") ?? "0"), 10) || 0));
    const minutesNum = Math.max(0, Math.min(59, parseInt(String(formData.get("minutes") ?? "0"), 10) || 0));
    const totalMs = (hoursNum * 60 + minutesNum) * 60 * 1000;

    if (totalMs <= 0) {
      return { success: false, error: "Countdown duration must be at least 1 minute." };
    }

    const startsAt = new Date().toISOString();
    const endsAt = new Date(Date.now() + totalMs).toISOString();

    const automaticBasicDiscount = {
      title: `TempoPulse Flash Deal 10% Off #${Date.now().toString().slice(-4)}`,
      startsAt,
      endsAt,
      customerGets: {
        value: { percentage: 0.1 },
        items: { all: true },
      },
    };

    let discountId = existingSettings.discountId || "";
    let updatedExisting = false;

    if (discountId) {
      const updateRes = await admin.graphql(
        `#graphql
        mutation updateAutoDiscount($id: ID!, $automaticBasicDiscount: DiscountAutomaticBasicInput!) {
          discountAutomaticBasicUpdate(id: $id, automaticBasicDiscount: $automaticBasicDiscount) {
            automaticDiscountNode {
              id
            }
            userErrors {
              field
              message
            }
          }
        }`,
        { variables: { id: discountId, automaticBasicDiscount } }
      );
      const updateJson = await updateRes.json();
      const updateNode = updateJson?.data?.discountAutomaticBasicUpdate?.automaticDiscountNode;
      const updateErrors = updateJson?.data?.discountAutomaticBasicUpdate?.userErrors || [];
      if (updateNode?.id && updateErrors.length === 0) {
        discountId = updateNode.id;
        updatedExisting = true;
      }
    }

    if (!updatedExisting) {
      const createRes = await admin.graphql(
        `#graphql
        mutation createAutoDiscount($automaticBasicDiscount: DiscountAutomaticBasicInput!) {
          discountAutomaticBasicCreate(automaticBasicDiscount: $automaticBasicDiscount) {
            automaticDiscountNode {
              id
            }
            userErrors {
              field
              message
            }
          }
        }`,
        { variables: { automaticBasicDiscount } }
      );
      const createJson = await createRes.json();
      const createErrors = createJson?.data?.discountAutomaticBasicCreate?.userErrors || [];
      const createdId = createJson?.data?.discountAutomaticBasicCreate?.automaticDiscountNode?.id;

      if (createErrors.length > 0 || !createdId) {
        return {
          success: false,
          error:
            createErrors.map((e) => `${e.field?.join(".") || "discount"}: ${e.message}`).join("; ") ||
            "Failed to create automatic 10% discount.",
        };
      }
      discountId = createdId;
    }

    const payload = {
      heading: String(formData.get("heading") ?? DEFAULT_SETTINGS.heading),
      urgencyNote: String(formData.get("urgencyNote") ?? ""),
      bgColor: String(formData.get("bgColor") ?? DEFAULT_SETTINGS.bgColor),
      borderColor: String(formData.get("borderColor") ?? DEFAULT_SETTINGS.borderColor),
      textColor: String(formData.get("textColor") ?? DEFAULT_SETTINGS.textColor),
      digitBgColor: String(formData.get("digitBgColor") ?? DEFAULT_SETTINGS.digitBgColor),
      digitTextColor: String(formData.get("digitTextColor") ?? DEFAULT_SETTINGS.digitTextColor),
      hours: String(hoursNum).padStart(2, "0"),
      minutes: String(minutesNum).padStart(2, "0"),
      discountPercent: 10,
      discountId,
      endsAt,
      active: true,
    };

    const setRes = await admin.graphql(
      `#graphql
      mutation setProductTimerSettings($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields {
            id
            key
            value
          }
          userErrors {
            field
            message
          }
        }
      }`,
      {
        variables: {
          metafields: [
            {
              ownerId,
              namespace: "product_timer",
              key: "settings",
              type: "json",
              value: JSON.stringify(payload),
            },
          ],
        },
      }
    );

    const setJson = await setRes.json();
    const userErrors = setJson?.data?.metafieldsSet?.userErrors || [];
    if (userErrors.length > 0) {
      return {
        success: false,
        error: userErrors.map((e) => `${e.field?.join(".") || "metafield"}: ${e.message}`).join("; "),
      };
    }

    const savedValue = setJson?.data?.metafieldsSet?.metafields?.[0]?.value;
    return { success: true, savedSettings: savedValue ? JSON.parse(savedValue) : payload };
  } catch (err) {
    const bodyText = err instanceof Response ? await err.text() : "";
    console.error("Save timer settings error:", err?.status, bodyText || err);
    return { success: false, error: bodyText || err?.message || "Failed to save settings." };
  }
};

export default function ProductTimerIndex() {
  const { settings, storeProducts, hasActivePayment } = useLoaderData();
  const actionData = useActionData();
  const navigation = useNavigation();
  const submit = useSubmit();

  const [heading, setHeading] = useState(settings.heading);
  const [urgencyNote, setUrgencyNote] = useState(settings.urgencyNote);
  const [bgColor, setBgColor] = useState(settings.bgColor);
  const [borderColor, setBorderColor] = useState(settings.borderColor);
  const [textColor, setTextColor] = useState(settings.textColor);
  const [digitBgColor, setDigitBgColor] = useState(settings.digitBgColor);
  const [digitTextColor, setDigitTextColor] = useState(settings.digitTextColor);
  const [hours, setHours] = useState(settings.hours);
  const [minutes, setMinutes] = useState(settings.minutes);
  const [endsAt, setEndsAt] = useState(settings.endsAt || "");
  const [isActive, setIsActive] = useState(Boolean(settings.active));
  const [selectedProductIndex, setSelectedProductIndex] = useState(0);
  const [saved, setSaved] = useState(false);

  const syncFormFromData = (data) => {
    if (!data) return;
    setHeading(data.heading ?? DEFAULT_SETTINGS.heading);
    setUrgencyNote(data.urgencyNote ?? "");
    setBgColor(data.bgColor ?? DEFAULT_SETTINGS.bgColor);
    setBorderColor(data.borderColor ?? DEFAULT_SETTINGS.borderColor);
    setTextColor(data.textColor ?? DEFAULT_SETTINGS.textColor);
    setDigitBgColor(data.digitBgColor ?? DEFAULT_SETTINGS.digitBgColor);
    setDigitTextColor(data.digitTextColor ?? DEFAULT_SETTINGS.digitTextColor);
    setHours(data.hours ?? DEFAULT_SETTINGS.hours);
    setMinutes(data.minutes ?? DEFAULT_SETTINGS.minutes);
    setEndsAt(data.endsAt ?? "");
    setIsActive(Boolean(data.active));
  };

  useEffect(() => {
    syncFormFromData(settings);
  }, [settings]);

  const submittingIntent =
    navigation.state === "submitting"
      ? String(navigation.formData?.get("intent") ?? "")
      : "";
  const isSaving =
    navigation.state === "submitting" && submittingIntent !== "subscribe";
  const submittingPlan =
    submittingIntent === "subscribe"
      ? String(navigation.formData?.get("planType") ?? "")
      : null;

  const isDealLive = isActive && endsAt && new Date(endsAt).getTime() > Date.now();

  useEffect(() => {
    if (actionData?.confirmationUrl) {
      if (window.top) {
        window.top.location.href = actionData.confirmationUrl;
      } else {
        window.location.href = actionData.confirmationUrl;
      }
      return;
    }

    if (actionData?.success) {
      if (actionData.savedSettings) {
        syncFormFromData(actionData.savedSettings);
      }
      setSaved(true);
      const timer = setTimeout(() => setSaved(false), 4000);
      return () => clearTimeout(timer);
    }
  }, [actionData]);

  const applyPreset = (preset) => {
    setBgColor(preset.bgColor);
    setBorderColor(preset.borderColor);
    setTextColor(preset.textColor);
    setDigitBgColor(preset.digitBgColor);
    setDigitTextColor(preset.digitTextColor);
  };

  const handleSave = () => {
    submit(
      { intent: "save", heading, urgencyNote, bgColor, borderColor, textColor, digitBgColor, digitTextColor, hours, minutes },
      { method: "post" }
    );
  };

  const handleStop = () => {
    submit({ intent: "stop" }, { method: "post" });
  };

  const handleSubscribe = (planType) => {
    submit({ intent: "subscribe", planType }, { method: "post" });
  };

  const currentProduct = storeProducts[selectedProductIndex] || {
    title: "Store Product",
    price: "0.00",
    image: null,
  };

  const discountedPrice = (parseFloat(currentProduct.price || "0") * 0.9).toFixed(2);

  return (
    <div style={{ padding: "28px 32px", minHeight: "100vh", backgroundColor: "#f1f2f4", fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif", color: "#1a1c1d" }}>
      <div style={{ maxWidth: "1080px", margin: "0 auto" }}>

        <div style={{ background: "#ffffff", padding: "20px 24px", borderRadius: "12px", border: "1px solid #e3e5e7", boxShadow: "0 1px 3px rgba(0,0,0,0.04)", marginBottom: "24px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <h1 style={{ fontSize: "20px", fontWeight: "700", margin: 0, letterSpacing: "-0.3px" }}>Product Page Countdown Timer</h1>
              <span style={{ backgroundColor: "#e3f1df", color: "#108043", fontSize: "11px", fontWeight: "700", padding: "3px 10px", borderRadius: "20px" }}>AUTO 10% OFF DISCOUNT</span>
            </div>
            <p style={{ fontSize: "13px", color: "#616a75", margin: "4px 0 0 0" }}>Automatically creates a real 10% off storewide Shopify discount synced with your product page countdown timer.</p>
          </div>
          <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
            {isDealLive && (
              <button
                type="button"
                onClick={handleStop}
                disabled={isSaving}
                style={{ backgroundColor: "#ffffff", color: "#b91c1c", border: "1px solid #fca5a5", padding: "11px 18px", borderRadius: "8px", fontSize: "14px", fontWeight: "600", cursor: isSaving ? "not-allowed" : "pointer" }}
              >
                End Deal
              </button>
            )}
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving}
              style={{ backgroundColor: isSaving ? "#8c9196" : "#111213", color: "#ffffff", border: "none", padding: "11px 26px", borderRadius: "8px", fontSize: "14px", fontWeight: "600", cursor: isSaving ? "not-allowed" : "pointer", boxShadow: "0 2px 6px rgba(0,0,0,0.12)" }}
            >
              {isSaving ? "Saving..." : (saved ? "✓ Saved & Synced" : "Save & Publish (10% Off)")}
            </button>
          </div>
        </div>

        {/* 双订阅计划展示区：月付 $78 / 年付 $798 */}
        <div style={{ background: "#ffffff", borderRadius: "12px", padding: "20px 24px", border: "1px solid #e3e5e7", boxShadow: "0 1px 3px rgba(0,0,0,0.04)", marginBottom: "24px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: hasActivePayment ? "0" : "16px" }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "4px" }}>
                <h2 style={{ fontSize: "16px", fontWeight: "700", margin: 0 }}>Subscription Plan</h2>
                <span style={{
                  backgroundColor: hasActivePayment ? "#e3f1df" : "#e4e5e7",
                  color: hasActivePayment ? "#108043" : "#202223",
                  fontSize: "11px",
                  fontWeight: "700",
                  padding: "2px 9px",
                  borderRadius: "12px",
                }}>
                  {hasActivePayment ? "Pro Active" : "Free Plan"}
                </span>
              </div>
              <p style={{ fontSize: "13px", color: "#616a75", margin: 0 }}>
                {hasActivePayment
                  ? "Your Pro subscription is active. Enjoy unlimited flash deal campaigns and priority support."
                  : "Upgrade to Pro to unlock unlimited countdown campaigns, automatic discount sync, and priority support."}
              </p>
            </div>
          </div>

          {!hasActivePayment && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", marginTop: "12px" }}>
              {/* 月付选项：$78 */}
              <div style={{ border: "1px solid #dcdfe3", borderRadius: "10px", padding: "18px", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                <div>
                  <h3 style={{ fontSize: "15px", fontWeight: "700", margin: "0 0 6px 0" }}>Monthly Plan</h3>
                  <div style={{ fontSize: "24px", fontWeight: "800", color: "#111213", marginBottom: "6px" }}>
                    $78 <span style={{ fontSize: "13px", color: "#616a75", fontWeight: "normal" }}>/ month</span>
                  </div>
                  <p style={{ fontSize: "12.5px", color: "#616a75", margin: 0 }}>Billed every 30 days. Cancel anytime.</p>
                </div>
                <button
                  type="button"
                  onClick={() => handleSubscribe("monthly")}
                  disabled={Boolean(submittingPlan)}
                  style={{
                    marginTop: "16px",
                    backgroundColor: "#111213",
                    color: "#ffffff",
                    border: "none",
                    padding: "10px 16px",
                    borderRadius: "8px",
                    fontSize: "13px",
                    fontWeight: "600",
                    cursor: submittingPlan ? "not-allowed" : "pointer",
                  }}
                >
                  {submittingPlan === "monthly" ? "Redirecting..." : "Subscribe Monthly ($78/mo)"}
                </button>
              </div>

              {/* 年付选项：$798 */}
              <div style={{ border: "2px solid #108043", borderRadius: "10px", padding: "18px", display: "flex", flexDirection: "column", justifyContent: "space-between", position: "relative", backgroundColor: "#fafdfb" }}>
                <span style={{ position: "absolute", top: "-10px", right: "14px", backgroundColor: "#108043", color: "#ffffff", fontSize: "10px", fontWeight: "700", padding: "2px 9px", borderRadius: "10px", textTransform: "uppercase" }}>
                  Save ~15%
                </span>
                <div>
                  <h3 style={{ fontSize: "15px", fontWeight: "700", margin: "0 0 6px 0" }}>Annual Plan</h3>
                  <div style={{ fontSize: "24px", fontWeight: "800", color: "#111213", marginBottom: "6px" }}>
                    $798 <span style={{ fontSize: "13px", color: "#616a75", fontWeight: "normal" }}>/ year</span>
                  </div>
                  <p style={{ fontSize: "12.5px", color: "#616a75", margin: 0 }}>$66.50/mo equivalent ($138 off per year). Billed once per year.</p>
                </div>
                <button
                  type="button"
                  onClick={() => handleSubscribe("annual")}
                  disabled={Boolean(submittingPlan)}
                  style={{
                    marginTop: "16px",
                    backgroundColor: "#108043",
                    color: "#ffffff",
                    border: "none",
                    padding: "10px 16px",
                    borderRadius: "8px",
                    fontSize: "13px",
                    fontWeight: "600",
                    cursor: submittingPlan ? "not-allowed" : "pointer",
                  }}
                >
                  {submittingPlan === "annual" ? "Redirecting..." : "Subscribe Annual ($798/yr)"}
                </button>
              </div>
            </div>
          )}
        </div>

        {isDealLive && (
          <div style={{ padding: "12px 18px", backgroundColor: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "10px", marginBottom: "20px", color: "#1e3a8a", fontSize: "13.5px", fontWeight: "500" }}>
            Active Deal: <strong>10% Automatic Discount</strong> is live at checkout and expires at <strong>{new Date(endsAt).toLocaleString()}</strong>.
          </div>
        )}

        {saved && (
          <div style={{ padding: "14px 18px", backgroundColor: "#e3f1df", border: "1px solid #9bc995", borderRadius: "10px", marginBottom: "20px", color: "#108043", fontSize: "14px", fontWeight: "500" }}>
            {actionData?.stopped
              ? "✓ Deal ended and the automatic 10% discount has been removed."
              : "✓ Settings updated! Your 10% automatic discount and product page countdown timer are now live."}
          </div>
        )}

        {actionData && actionData.success === false && (
          <div style={{ padding: "14px 18px", backgroundColor: "#fff4f4", border: "1px solid #f5c2c7", borderRadius: "10px", marginBottom: "20px", color: "#842029", fontSize: "14px", fontWeight: "500" }}>
            ✗ Save failed: {actionData.error || "Unknown error"}
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1.1fr 0.9fr", gap: "24px", alignItems: "start" }}>

          <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
            <div style={{ background: "#ffffff", borderRadius: "12px", padding: "22px", border: "1px solid #e3e5e7", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
              <h3 style={{ fontSize: "15px", fontWeight: "700", margin: "0 0 4px 0" }}>Quick Theme Presets</h3>
              <p style={{ fontSize: "12.5px", color: "#616a75", margin: "0 0 14px 0" }}>One-click designer color schemes tailored for high conversion.</p>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "10px" }}>
                {THEME_PRESETS.map((preset) => (
                  <button
                    key={preset.name}
                    type="button"
                    onClick={() => applyPreset(preset)}
                    style={{
                      padding: "12px",
                      borderRadius: "10px",
                      border: bgColor === preset.bgColor && digitBgColor === preset.digitBgColor ? "2px solid #111213" : "1px solid #dcdfe3",
                      background: preset.bgColor,
                      color: preset.textColor,
                      cursor: "pointer",
                      textAlign: "left",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                      <span style={{ width: "16px", height: "16px", borderRadius: "4px", backgroundColor: preset.digitBgColor, display: "inline-block" }}></span>
                      <span style={{ fontSize: "10px", fontWeight: "700", opacity: 0.75 }}>{preset.badge}</span>
                    </div>
                    <div style={{ fontSize: "12px", fontWeight: "700" }}>{preset.name}</div>
                  </button>
                ))}
              </div>
            </div>

            <div style={{ background: "#ffffff", borderRadius: "12px", padding: "22px", border: "1px solid #e3e5e7", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
              <h3 style={{ fontSize: "15px", fontWeight: "700", margin: "0 0 16px 0" }}>Content & Countdown Duration (Auto 10% Off)</h3>
              <div style={{ marginBottom: "14px" }}>
                <label style={{ display: "block", fontSize: "13px", fontWeight: "600", marginBottom: "6px", color: "#303336" }}>Badge Headline</label>
                <input type="text" value={heading} onChange={(e) => setHeading(e.target.value)} style={{ width: "100%", padding: "10px 12px", borderRadius: "8px", border: "1px solid #c9cccf", fontSize: "14px", boxSizing: "border-box" }} />
              </div>
              <div style={{ marginBottom: "16px" }}>
                <label style={{ display: "block", fontSize: "13px", fontWeight: "600", marginBottom: "6px", color: "#303336" }}>Urgency Subtext</label>
                <input type="text" value={urgencyNote} onChange={(e) => setUrgencyNote(e.target.value)} style={{ width: "100%", padding: "10px 12px", borderRadius: "8px", border: "1px solid #c9cccf", fontSize: "14px", boxSizing: "border-box" }} />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "14px" }}>
                <div>
                  <label style={{ display: "block", fontSize: "13px", fontWeight: "600", marginBottom: "6px", color: "#303336" }}>Hours</label>
                  <input type="number" min="0" max="99" value={hours} onChange={(e) => setHours(e.target.value)} style={{ width: "100%", padding: "10px 12px", borderRadius: "8px", border: "1px solid #c9cccf", fontSize: "14px", boxSizing: "border-box" }} />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "13px", fontWeight: "600", marginBottom: "6px", color: "#303336" }}>Minutes</label>
                  <input type="number" min="0" max="59" value={minutes} onChange={(e) => setMinutes(e.target.value)} style={{ width: "100%", padding: "10px 12px", borderRadius: "8px", border: "1px solid #c9cccf", fontSize: "14px", boxSizing: "border-box" }} />
                </div>
              </div>
            </div>

            <div style={{ background: "#ffffff", borderRadius: "12px", padding: "22px", border: "1px solid #e3e5e7", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
              <h3 style={{ fontSize: "15px", fontWeight: "700", margin: "0 0 16px 0" }}>Custom Color Fine-Tuning</h3>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: "14px" }}>
                <div>
                  <label style={{ display: "block", fontSize: "12.5px", fontWeight: "600", marginBottom: "6px", color: "#4a4f55" }}>Card Background</label>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", border: "1px solid #c9cccf", padding: "4px 8px", borderRadius: "8px" }}>
                    <input type="color" value={bgColor} onChange={(e) => setBgColor(e.target.value)} style={{ width: "28px", height: "28px", border: "none", background: "none", cursor: "pointer" }} />
                    <span style={{ fontSize: "13px", fontFamily: "monospace" }}>{bgColor}</span>
                  </div>
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "12.5px", fontWeight: "600", marginBottom: "6px", color: "#4a4f55" }}>Border Accent</label>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", border: "1px solid #c9cccf", padding: "4px 8px", borderRadius: "8px" }}>
                    <input type="color" value={borderColor} onChange={(e) => setBorderColor(e.target.value)} style={{ width: "28px", height: "28px", border: "none", background: "none", cursor: "pointer" }} />
                    <span style={{ fontSize: "13px", fontFamily: "monospace" }}>{borderColor}</span>
                  </div>
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "12.5px", fontWeight: "600", marginBottom: "6px", color: "#4a4f55" }}>Timer Box Fill</label>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", border: "1px solid #c9cccf", padding: "4px 8px", borderRadius: "8px" }}>
                    <input type="color" value={digitBgColor} onChange={(e) => setDigitBgColor(e.target.value)} style={{ width: "28px", height: "28px", border: "none", background: "none", cursor: "pointer" }} />
                    <span style={{ fontSize: "13px", fontFamily: "monospace" }}>{digitBgColor}</span>
                  </div>
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "12.5px", fontWeight: "600", marginBottom: "6px", color: "#4a4f55" }}>Heading & Digit Text</label>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <input type="color" title="Heading Text" value={textColor} onChange={(e) => setTextColor(e.target.value)} style={{ flex: 1, height: "38px", border: "1px solid #c9cccf", borderRadius: "8px", cursor: "pointer" }} />
                    <input type="color" title="Digit Text" value={digitTextColor} onChange={(e) => setDigitTextColor(e.target.value)} style={{ flex: 1, height: "38px", border: "1px solid #c9cccf", borderRadius: "8px", cursor: "pointer" }} />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div style={{ background: "#ffffff", borderRadius: "12px", padding: "24px", border: "1px solid #e3e5e7", boxShadow: "0 4px 12px rgba(0,0,0,0.05)", position: "sticky", top: "24px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px", paddingBottom: "12px", borderBottom: "1px solid #f0f1f3" }}>
              <span style={{ fontSize: "12px", fontWeight: "700", color: "#616a75", textTransform: "uppercase", letterSpacing: "0.5px" }}>Live Store Product Preview</span>
              <span style={{ fontSize: "11px", color: "#108043", backgroundColor: "#e3f1df", padding: "2px 8px", borderRadius: "6px", fontWeight: "600" }}>10% Off at Checkout</span>
            </div>

            {storeProducts.length > 0 && (
              <div style={{ marginBottom: "14px" }}>
                <label style={{ display: "block", fontSize: "12px", fontWeight: "600", color: "#4a4f55", marginBottom: "6px" }}>
                  Preview with your store product ({storeProducts.length} loaded):
                </label>
                <select
                  value={selectedProductIndex}
                  onChange={(e) => setSelectedProductIndex(Number(e.target.value))}
                  style={{ width: "100%", padding: "8px 10px", borderRadius: "8px", border: "1px solid #c9cccf", fontSize: "13px", backgroundColor: "#fff" }}
                >
                  {storeProducts.map((prod, idx) => (
                    <option key={prod.id} value={idx}>
                      {prod.title} — ${prod.price}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div style={{ padding: "16px", backgroundColor: "#fafafa", borderRadius: "10px", border: "1px dashed #d2d5d8" }}>
              <div style={{
                background: bgColor,
                border: `1.5px solid ${borderColor}`,
                color: textColor,
                padding: "16px 18px",
                borderRadius: "12px",
                marginBottom: "18px",
                boxShadow: "0 4px 14px rgba(0, 0, 0, 0.05)",
              }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
                  <div style={{ flex: 1, minWidth: "150px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                      <span style={{ display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", background: digitBgColor }}></span>
                      <span style={{ fontWeight: "800", fontSize: "12.5px", letterSpacing: "0.5px", textTransform: "uppercase" }}>{heading}</span>
                    </div>
                    {urgencyNote && <div style={{ fontSize: "12px", opacity: 0.85, lineHeight: 1.4 }}>{urgencyNote}</div>}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
                    <div style={{ background: digitBgColor, color: digitTextColor, padding: "7px 9px", borderRadius: "8px", minWidth: "42px", textAlign: "center" }}>
                      <div style={{ fontSize: "16px", fontWeight: "800", lineHeight: 1.1 }}>{String(hours).padStart(2, "0")}</div>
                      <div style={{ fontSize: "8.5px", fontWeight: "600", opacity: 0.85, marginTop: "2px" }}>HRS</div>
                    </div>
                    <span style={{ fontWeight: "800", fontSize: "15px", opacity: 0.6 }}>:</span>
                    <div style={{ background: digitBgColor, color: digitTextColor, padding: "7px 9px", borderRadius: "8px", minWidth: "42px", textAlign: "center" }}>
                      <div style={{ fontSize: "16px", fontWeight: "800", lineHeight: 1.1 }}>{String(minutes).padStart(2, "0")}</div>
                      <div style={{ fontSize: "8.5px", fontWeight: "600", opacity: 0.85, marginTop: "2px" }}>MIN</div>
                    </div>
                    <span style={{ fontWeight: "800", fontSize: "15px", opacity: 0.6 }}>:</span>
                    <div style={{ background: digitBgColor, color: digitTextColor, padding: "7px 9px", borderRadius: "8px", minWidth: "42px", textAlign: "center" }}>
                      <div style={{ fontSize: "16px", fontWeight: "800", lineHeight: 1.1 }}>48</div>
                      <div style={{ fontSize: "8.5px", fontWeight: "600", opacity: 0.85, marginTop: "2px" }}>SEC</div>
                    </div>
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", gap: "12px", alignItems: "center", marginBottom: "14px" }}>
                {currentProduct.image && (
                  <img
                    src={currentProduct.image}
                    alt={currentProduct.title}
                    style={{ width: "56px", height: "56px", objectFit: "cover", borderRadius: "8px", border: "1px solid #e1e3e5" }}
                  />
                )}
                <div>
                  <div style={{ fontSize: "11px", color: "#8c9196", textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: "2px" }}>STOREFRONT PRODUCT</div>
                  <div style={{ fontSize: "18px", fontWeight: "700", color: "#111213", marginBottom: "2px" }}>{currentProduct.title}</div>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <span style={{ fontSize: "15px", fontWeight: "700", color: "#108043" }}>${discountedPrice}</span>
                    <span style={{ fontSize: "13px", color: "#8c9196", textDecoration: "line-through" }}>${currentProduct.price}</span>
                    <span style={{ fontSize: "11px", fontWeight: "700", color: "#108043", backgroundColor: "#e3f1df", padding: "1px 6px", borderRadius: "4px" }}>-10%</span>
                  </div>
                </div>
              </div>

              <div style={{ backgroundColor: "#111213", color: "#fff", textAlign: "center", padding: "12px", borderRadius: "6px", fontSize: "13px", fontWeight: "600", opacity: 0.9 }}>
                Add to cart
              </div>
            </div>

            <div style={{ marginTop: "14px", fontSize: "12px", color: "#616a75", lineHeight: 1.5 }}>
              <strong>How to enable:</strong> Go to <em>Online Store → Themes → Customize → App embeds</em>, toggle on <strong>Product Deal Countdown</strong>, and click Save.
            </div>
          </div>

        </div>
      </div>
    </div>
  );
}
