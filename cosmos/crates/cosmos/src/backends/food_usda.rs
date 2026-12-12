//! Whole-food and prepared-meal nutrition from **USDA FoodData Central**
//! (SR Legacy / Foundation Foods / Survey FNDDS, public domain CC0).
//!
//! Open Food Facts is a packaged-product barcode database and returns branded
//! snacks (such as applesauce pouches or board games) when queried for generic
//! whole foods like "apple" or "eggs". This module supplies:
//!
//! 1. An instant, zero-quota built-in table of common everyday whole foods and
//!    staple drinks with verified USDA FoodData Central SR Legacy / Foundation
//!    per-serving nutrition and natural household serving sizes.
//! 2. A bounded live fallback to the USDA FoodData Central `Survey (FNDDS)`
//!    search API (using `COSMOS_USDA_FDC_API_KEY` when set, otherwise USDA's
//!    public `DEMO_KEY`) for arbitrary unbranded or prepared dishes not in the
//!    built-in table, scaling per-100g nutrients to the best household portion.
//!
//! Nutrient values use Cosmos's `NutrientType` unit convention: calories in
//! kcal, macros in grams, minerals and vitamin C in milligrams, vitamin A in
//! micrograms. Nothing is fabricated by an LLM.

use std::collections::HashSet;

use cosmos_protocol::common::food::{self, NutrientType};
use serde::Deserialize;

use super::food::FoodLookup;
use super::{BackendError, http};

const FDC_SEARCH_ENDPOINT: &str = "https://api.nal.usda.gov/fdc/v1/foods/search";
const FDC_DEMO_KEY: &str = "DEMO_KEY";
const USER_AGENT: &str = "luma-cosmos/1.0 (https://github.com/TheAndersMadsen/luma)";

/// One verified USDA FoodData Central SR Legacy / Foundation per-serving entry.
struct UsdaWholeFood {
    /// Canonical wearer-facing food name.
    name: &'static str,
    /// Normalized aliases (singular lowercase) that resolve to this entry.
    aliases: &'static [&'static str],
    /// Household serving description matching the nutrient figures below.
    serving_size: &'static str,
    /// USDA FDC ID for provenance.
    fdc_id: &'static str,
    calories: f32,
    protein: f32,
    carbs: f32,
    fat: f32,
    saturated_fat: f32,
    fiber: f32,
    sugars: f32,
    sodium_mg: f32,
    potassium_mg: f32,
    cholesterol_mg: f32,
    calcium_mg: f32,
    iron_mg: f32,
    vitamin_c_mg: f32,
    vitamin_a_mcg: f32,
}

macro_rules! whole_food {
    (
        $name:expr, [$($alias:expr),+ $(,)?], $serving:expr, $fdc:expr,
        kcal: $kcal:expr, p: $p:expr, c: $c:expr, f: $f:expr,
        sat: $sat:expr, fib: $fib:expr, sug: $sug:expr,
        na: $na:expr, k: $k:expr, chol: $chol:expr,
        ca: $ca:expr, fe: $fe:expr, vc: $vc:expr, va: $va:expr $(,)?
    ) => {
        UsdaWholeFood {
            name: $name,
            aliases: &[$($alias),+],
            serving_size: $serving,
            fdc_id: $fdc,
            calories: $kcal,
            protein: $p,
            carbs: $c,
            fat: $f,
            saturated_fat: $sat,
            fiber: $fib,
            sugars: $sug,
            sodium_mg: $na,
            potassium_mg: $k,
            cholesterol_mg: $chol,
            calcium_mg: $ca,
            iron_mg: $fe,
            vitamin_c_mg: $vc,
            vitamin_a_mcg: $va,
        }
    };
}

/// Public-domain USDA FoodData Central SR Legacy / Foundation per-serving values.
const WHOLE_FOODS: &[UsdaWholeFood] = &[
    // --- Fruits ---
    whole_food!(
        "Apple", ["apple", "red apple", "green apple", "honeycrisp apple", "gala apple", "fuji apple", "granny smith apple"],
        "1 medium (182 g)", "171688",
        kcal: 95.0, p: 0.5, c: 25.1, f: 0.3, sat: 0.1, fib: 4.4, sug: 18.9,
        na: 2.0, k: 195.0, chol: 0.0, ca: 11.0, fe: 0.2, vc: 8.4, va: 5.0
    ),
    whole_food!(
        "Banana", ["banana"],
        "1 medium (118 g)", "173944",
        kcal: 105.0, p: 1.3, c: 27.0, f: 0.4, sat: 0.1, fib: 3.1, sug: 14.4,
        na: 1.0, k: 422.0, chol: 0.0, ca: 6.0, fe: 0.3, vc: 10.3, va: 4.0
    ),
    whole_food!(
        "Orange", ["orange", "navel orange", "clementine", "mandarin", "tangerine"],
        "1 medium (131 g)", "169097",
        kcal: 62.0, p: 1.2, c: 15.4, f: 0.2, sat: 0.0, fib: 3.1, sug: 12.2,
        na: 0.0, k: 237.0, chol: 0.0, ca: 52.0, fe: 0.1, vc: 69.7, va: 14.0
    ),
    whole_food!(
        "Strawberries", ["strawberry"],
        "1 cup (144 g)", "167762",
        kcal: 46.0, p: 1.0, c: 11.1, f: 0.4, sat: 0.0, fib: 2.9, sug: 7.0,
        na: 1.0, k: 220.0, chol: 0.0, ca: 23.0, fe: 0.6, vc: 84.7, va: 1.0
    ),
    whole_food!(
        "Blueberries", ["blueberry"],
        "1 cup (148 g)", "171711",
        kcal: 84.0, p: 1.1, c: 21.4, f: 0.5, sat: 0.0, fib: 3.6, sug: 14.7,
        na: 1.0, k: 114.0, chol: 0.0, ca: 9.0, fe: 0.4, vc: 14.4, va: 4.0
    ),
    whole_food!(
        "Raspberries", ["raspberry"],
        "1 cup (123 g)", "167755",
        kcal: 64.0, p: 1.5, c: 14.7, f: 0.8, sat: 0.0, fib: 8.0, sug: 5.4,
        na: 1.0, k: 186.0, chol: 0.0, ca: 31.0, fe: 0.8, vc: 32.2, va: 2.0
    ),
    whole_food!(
        "Grapes", ["grape", "grapes", "red grape", "green grape"],
        "1 cup (151 g)", "174683",
        kcal: 104.0, p: 1.1, c: 27.3, f: 0.2, sat: 0.1, fib: 1.4, sug: 23.4,
        na: 3.0, k: 288.0, chol: 0.0, ca: 15.0, fe: 0.5, vc: 4.8, va: 5.0
    ),
    whole_food!(
        "Pear", ["pear"],
        "1 medium (178 g)", "169118",
        kcal: 101.0, p: 0.6, c: 27.1, f: 0.2, sat: 0.0, fib: 5.5, sug: 17.4,
        na: 2.0, k: 206.0, chol: 0.0, ca: 16.0, fe: 0.3, vc: 7.7, va: 2.0
    ),
    whole_food!(
        "Peach", ["peach"],
        "1 medium (150 g)", "169928",
        kcal: 59.0, p: 1.4, c: 14.3, f: 0.4, sat: 0.0, fib: 2.3, sug: 12.6,
        na: 0.0, k: 285.0, chol: 0.0, ca: 9.0, fe: 0.4, vc: 9.9, va: 24.0
    ),
    whole_food!(
        "Mango", ["mango"],
        "1 cup pieces (165 g)", "169910",
        kcal: 99.0, p: 1.4, c: 24.7, f: 0.6, sat: 0.2, fib: 2.6, sug: 22.5,
        na: 2.0, k: 277.0, chol: 0.0, ca: 18.0, fe: 0.3, vc: 60.1, va: 89.0
    ),
    whole_food!(
        "Pineapple", ["pineapple"],
        "1 cup chunks (165 g)", "169124",
        kcal: 82.0, p: 0.9, c: 21.6, f: 0.2, sat: 0.0, fib: 2.3, sug: 16.3,
        na: 2.0, k: 180.0, chol: 0.0, ca: 21.0, fe: 0.5, vc: 78.9, va: 5.0
    ),
    whole_food!(
        "Watermelon", ["watermelon"],
        "1 cup diced (152 g)", "167765",
        kcal: 46.0, p: 0.9, c: 11.5, f: 0.2, sat: 0.0, fib: 0.6, sug: 9.4,
        na: 2.0, k: 170.0, chol: 0.0, ca: 11.0, fe: 0.4, vc: 12.3, va: 43.0
    ),
    whole_food!(
        "Kiwi", ["kiwi", "kiwifruit"],
        "1 medium (69 g)", "168153",
        kcal: 42.0, p: 0.8, c: 10.1, f: 0.4, sat: 0.0, fib: 2.1, sug: 6.2,
        na: 2.0, k: 215.0, chol: 0.0, ca: 23.0, fe: 0.2, vc: 64.0, va: 3.0
    ),
    whole_food!(
        "Avocado", ["avocado"],
        "1/2 medium (100 g)", "171705",
        kcal: 160.0, p: 2.0, c: 8.5, f: 14.7, sat: 2.1, fib: 6.7, sug: 0.7,
        na: 7.0, k: 485.0, chol: 0.0, ca: 12.0, fe: 0.6, vc: 10.0, va: 7.0
    ),
    whole_food!(
        "Cherries", ["cherry"],
        "1 cup (138 g)", "171719",
        kcal: 87.0, p: 1.5, c: 22.1, f: 0.3, sat: 0.1, fib: 2.9, sug: 17.7,
        na: 0.0, k: 306.0, chol: 0.0, ca: 18.0, fe: 0.5, vc: 9.7, va: 4.0
    ),
    // --- Vegetables ---
    whole_food!(
        "Broccoli", ["broccoli"],
        "1 cup chopped (91 g)", "170379",
        kcal: 31.0, p: 2.6, c: 6.0, f: 0.3, sat: 0.0, fib: 2.4, sug: 1.5,
        na: 30.0, k: 288.0, chol: 0.0, ca: 43.0, fe: 0.7, vc: 81.2, va: 28.0
    ),
    whole_food!(
        "Carrot", ["carrot"],
        "1 medium (61 g)", "170393",
        kcal: 25.0, p: 0.6, c: 5.8, f: 0.1, sat: 0.0, fib: 1.7, sug: 2.9,
        na: 42.0, k: 195.0, chol: 0.0, ca: 20.0, fe: 0.2, vc: 3.6, va: 509.0
    ),
    whole_food!(
        "Tomato", ["tomato", "cherry tomato"],
        "1 medium (123 g)", "170457",
        kcal: 22.0, p: 1.1, c: 4.8, f: 0.2, sat: 0.0, fib: 1.5, sug: 3.2,
        na: 6.0, k: 292.0, chol: 0.0, ca: 12.0, fe: 0.3, vc: 16.9, va: 52.0
    ),
    whole_food!(
        "Cucumber", ["cucumber"],
        "1 cup sliced (104 g)", "168409",
        kcal: 16.0, p: 0.7, c: 3.8, f: 0.1, sat: 0.0, fib: 0.5, sug: 1.7,
        na: 2.0, k: 153.0, chol: 0.0, ca: 17.0, fe: 0.3, vc: 2.9, va: 5.0
    ),
    whole_food!(
        "Spinach", ["spinach"],
        "1 cup raw (30 g)", "168462",
        kcal: 7.0, p: 0.9, c: 1.1, f: 0.1, sat: 0.0, fib: 0.7, sug: 0.1,
        na: 24.0, k: 167.0, chol: 0.0, ca: 30.0, fe: 0.8, vc: 8.4, va: 141.0
    ),
    whole_food!(
        "Garden salad", ["salad", "green salad", "side salad", "garden salad"],
        "1 bowl (150 g)", "169247",
        kcal: 33.0, p: 1.9, c: 6.2, f: 0.4, sat: 0.1, fib: 2.6, sug: 2.7,
        na: 28.0, k: 340.0, chol: 0.0, ca: 42.0, fe: 1.1, vc: 22.0, va: 190.0
    ),
    whole_food!(
        "Potato", ["potato", "baked potato", "boiled potato"],
        "1 medium (173 g)", "170030",
        kcal: 161.0, p: 4.3, c: 36.6, f: 0.2, sat: 0.1, fib: 3.8, sug: 2.0,
        na: 17.0, k: 926.0, chol: 0.0, ca: 26.0, fe: 1.9, vc: 16.6, va: 1.0
    ),
    whole_food!(
        "Sweet potato", ["sweet potato", "baked sweet potato"],
        "1 medium (114 g)", "168483",
        kcal: 103.0, p: 2.3, c: 23.6, f: 0.2, sat: 0.1, fib: 3.8, sug: 7.4,
        na: 41.0, k: 542.0, chol: 0.0, ca: 43.0, fe: 0.8, vc: 22.3, va: 1096.0
    ),
    // --- Eggs, Meat, Poultry & Fish ---
    whole_food!(
        "Egg", ["egg", "boiled egg", "hard boiled egg", "soft boiled egg", "poached egg"],
        "1 large (50 g)", "171287",
        kcal: 72.0, p: 6.3, c: 0.4, f: 4.8, sat: 1.6, fib: 0.0, sug: 0.2,
        na: 71.0, k: 69.0, chol: 186.0, ca: 28.0, fe: 0.9, vc: 0.0, va: 80.0
    ),
    whole_food!(
        "Fried egg", ["fried egg"],
        "1 large (46 g)", "173423",
        kcal: 90.0, p: 6.3, c: 0.4, f: 6.8, sat: 2.0, fib: 0.0, sug: 0.2,
        na: 94.0, k: 70.0, chol: 184.0, ca: 29.0, fe: 0.9, vc: 0.0, va: 101.0
    ),
    whole_food!(
        "Scrambled egg", ["scrambled egg"],
        "1 large (61 g)", "172187",
        kcal: 91.0, p: 6.1, c: 1.0, f: 6.7, sat: 2.1, fib: 0.0, sug: 0.8,
        na: 88.0, k: 81.0, chol: 169.0, ca: 40.0, fe: 0.8, vc: 0.0, va: 98.0
    ),
    whole_food!(
        "Egg white", ["egg white"],
        "1 large (33 g)", "172183",
        kcal: 17.0, p: 3.6, c: 0.2, f: 0.1, sat: 0.0, fib: 0.0, sug: 0.2,
        na: 55.0, k: 54.0, chol: 0.0, ca: 2.0, fe: 0.0, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Chicken breast", ["chicken breast", "grilled chicken breast", "roasted chicken breast", "baked chicken breast", "chicken"],
        "1 cooked breast (120 g)", "171477",
        kcal: 198.0, p: 37.2, c: 0.0, f: 4.3, sat: 1.2, fib: 0.0, sug: 0.0,
        na: 89.0, k: 307.0, chol: 102.0, ca: 18.0, fe: 1.2, vc: 0.0, va: 7.0
    ),
    whole_food!(
        "Chicken thigh", ["chicken thigh"],
        "1 cooked thigh (116 g)", "173627",
        kcal: 226.0, p: 28.8, c: 0.0, f: 11.4, sat: 3.1, fib: 0.0, sug: 0.0,
        na: 102.0, k: 278.0, chol: 108.0, ca: 14.0, fe: 1.5, vc: 0.0, va: 18.0
    ),
    whole_food!(
        "Turkey breast", ["turkey breast", "turkey"],
        "3 oz cooked (85 g)", "171496",
        kcal: 125.0, p: 25.6, c: 0.0, f: 1.8, sat: 0.5, fib: 0.0, sug: 0.0,
        na: 84.0, k: 212.0, chol: 65.0, ca: 12.0, fe: 0.6, vc: 0.0, va: 8.0
    ),
    whole_food!(
        "Beef steak", ["steak", "beef steak", "sirloin steak", "beef"],
        "6 oz cooked (170 g)", "170615",
        kcal: 343.0, p: 47.6, c: 0.0, f: 15.6, sat: 6.0, fib: 0.0, sug: 0.0,
        na: 95.0, k: 564.0, chol: 146.0, ca: 34.0, fe: 3.4, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Bacon", ["bacon"],
        "1 cooked slice (8 g)", "168322",
        kcal: 43.0, p: 3.0, c: 0.1, f: 3.3, sat: 1.1, fib: 0.0, sug: 0.0,
        na: 137.0, k: 45.0, chol: 9.0, ca: 1.0, fe: 0.1, vc: 0.0, va: 1.0
    ),
    whole_food!(
        "Salmon", ["salmon", "grilled salmon", "baked salmon"],
        "1 fillet (154 g)", "175168",
        kcal: 317.0, p: 34.0, c: 0.0, f: 19.0, sat: 3.9, fib: 0.0, sug: 0.0,
        na: 94.0, k: 591.0, chol: 97.0, ca: 23.0, fe: 0.5, vc: 5.7, va: 106.0
    ),
    whole_food!(
        "Tuna", ["tuna", "canned tuna"],
        "3 oz drained (85 g)", "171986",
        kcal: 73.0, p: 16.5, c: 0.0, f: 0.8, sat: 0.2, fib: 0.0, sug: 0.0,
        na: 210.0, k: 152.0, chol: 36.0, ca: 15.0, fe: 1.4, vc: 0.0, va: 5.0
    ),
    whole_food!(
        "Shrimp", ["shrimp", "prawn"],
        "3 oz cooked (85 g)", "175180",
        kcal: 84.0, p: 20.4, c: 0.2, f: 0.2, sat: 0.0, fib: 0.0, sug: 0.0,
        na: 94.0, k: 220.0, chol: 161.0, ca: 60.0, fe: 0.4, vc: 0.0, va: 71.0
    ),
    whole_food!(
        "Tofu", ["tofu"],
        "1/2 cup firm (126 g)", "172475",
        kcal: 181.0, p: 21.8, c: 3.5, f: 11.0, sat: 1.6, fib: 2.9, sug: 0.0,
        na: 18.0, k: 299.0, chol: 0.0, ca: 861.0, fe: 3.4, vc: 0.3, va: 10.0
    ),
    // --- Dairy & Plant Milks ---
    whole_food!(
        "Milk", ["milk", "whole milk"],
        "1 cup (244 g)", "171265",
        kcal: 149.0, p: 7.7, c: 11.7, f: 7.9, sat: 4.6, fib: 0.0, sug: 12.3,
        na: 105.0, k: 322.0, chol: 24.0, ca: 276.0, fe: 0.1, vc: 0.0, va: 112.0
    ),
    whole_food!(
        "Skim milk", ["skim milk", "nonfat milk", "fat free milk"],
        "1 cup (245 g)", "171269",
        kcal: 83.0, p: 8.3, c: 12.2, f: 0.2, sat: 0.1, fib: 0.0, sug: 12.5,
        na: 103.0, k: 382.0, chol: 5.0, ca: 299.0, fe: 0.1, vc: 0.0, va: 149.0
    ),
    whole_food!(
        "Oat milk", ["oat milk"],
        "1 cup (240 ml)", "2257046",
        kcal: 120.0, p: 3.0, c: 16.0, f: 5.0, sat: 0.5, fib: 2.0, sug: 7.0,
        na: 101.0, k: 389.0, chol: 0.0, ca: 350.0, fe: 0.3, vc: 0.0, va: 150.0
    ),
    whole_food!(
        "Almond milk", ["almond milk"],
        "1 cup unsweetened (240 ml)", "174832",
        kcal: 37.0, p: 1.4, c: 1.4, f: 2.9, sat: 0.2, fib: 0.5, sug: 0.0,
        na: 173.0, k: 161.0, chol: 0.0, ca: 482.0, fe: 0.7, vc: 0.0, va: 151.0
    ),
    whole_food!(
        "Greek yogurt", ["greek yogurt", "plain greek yogurt"],
        "1 cup (200 g)", "170903",
        kcal: 146.0, p: 19.9, c: 7.8, f: 3.8, sat: 2.5, fib: 0.0, sug: 7.1,
        na: 68.0, k: 282.0, chol: 20.0, ca: 230.0, fe: 0.1, vc: 0.0, va: 92.0
    ),
    whole_food!(
        "Yogurt", ["yogurt", "plain yogurt"],
        "1 cup (245 g)", "171284",
        kcal: 149.0, p: 8.5, c: 11.4, f: 8.0, sat: 5.1, fib: 0.0, sug: 11.4,
        na: 113.0, k: 380.0, chol: 32.0, ca: 296.0, fe: 0.1, vc: 1.2, va: 66.0
    ),
    whole_food!(
        "Cheddar cheese", ["cheese", "cheddar cheese", "cheddar"],
        "1 slice (28 g)", "173414",
        kcal: 115.0, p: 6.4, c: 0.9, f: 9.4, sat: 5.4, fib: 0.0, sug: 0.1,
        na: 185.0, k: 22.0, chol: 28.0, ca: 202.0, fe: 0.0, vc: 0.0, va: 94.0
    ),
    whole_food!(
        "Cottage cheese", ["cottage cheese"],
        "1/2 cup (113 g)", "173417",
        kcal: 92.0, p: 11.8, c: 4.9, f: 2.6, sat: 1.4, fib: 0.0, sug: 4.6,
        na: 348.0, k: 136.0, chol: 14.0, ca: 116.0, fe: 0.2, vc: 0.0, va: 33.0
    ),
    whole_food!(
        "Butter", ["butter"],
        "1 tbsp (14 g)", "173410",
        kcal: 102.0, p: 0.1, c: 0.0, f: 11.5, sat: 7.3, fib: 0.0, sug: 0.0,
        na: 91.0, k: 3.0, chol: 31.0, ca: 3.0, fe: 0.0, vc: 0.0, va: 97.0
    ),
    // --- Grains, Breads & Cereals ---
    whole_food!(
        "Oatmeal", ["oatmeal", "oat", "oats", "porridge", "rolled oat"],
        "1 cup cooked (234 g)", "173905",
        kcal: 158.0, p: 5.5, c: 27.4, f: 3.2, sat: 0.6, fib: 4.0, sug: 0.6,
        na: 115.0, k: 143.0, chol: 0.0, ca: 21.0, fe: 2.1, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "White rice", ["rice", "white rice", "steamed rice", "cooked rice"],
        "1 cup cooked (158 g)", "169757",
        kcal: 205.0, p: 4.3, c: 44.5, f: 0.4, sat: 0.1, fib: 0.6, sug: 0.1,
        na: 2.0, k: 55.0, chol: 0.0, ca: 16.0, fe: 1.9, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Brown rice", ["brown rice"],
        "1 cup cooked (195 g)", "169704",
        kcal: 216.0, p: 5.0, c: 44.8, f: 1.8, sat: 0.4, fib: 3.5, sug: 0.7,
        na: 10.0, k: 84.0, chol: 0.0, ca: 20.0, fe: 0.8, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Bread", ["bread", "toast", "slice of bread", "whole wheat bread", "wheat bread", "white bread", "sourdough bread", "sourdough"],
        "1 slice (28 g)", "172687",
        kcal: 79.0, p: 3.6, c: 13.8, f: 1.1, sat: 0.2, fib: 1.9, sug: 1.4,
        na: 144.0, k: 69.0, chol: 0.0, ca: 30.0, fe: 0.7, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Pasta", ["pasta", "spaghetti", "noodle", "macaroni"],
        "1 cup cooked (140 g)", "169738",
        kcal: 221.0, p: 8.1, c: 43.2, f: 1.3, sat: 0.2, fib: 2.5, sug: 0.8,
        na: 1.0, k: 62.0, chol: 0.0, ca: 10.0, fe: 1.8, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Quinoa", ["quinoa"],
        "1 cup cooked (185 g)", "168917",
        kcal: 222.0, p: 8.1, c: 39.4, f: 3.6, sat: 0.4, fib: 5.2, sug: 1.6,
        na: 13.0, k: 318.0, chol: 0.0, ca: 31.0, fe: 2.8, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Bagel", ["bagel"],
        "1 medium (98 g)", "172669",
        kcal: 270.0, p: 10.5, c: 53.0, f: 1.5, sat: 0.3, fib: 2.3, sug: 6.4,
        na: 443.0, k: 100.0, chol: 0.0, ca: 21.0, fe: 3.6, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Croissant", ["croissant"],
        "1 medium (57 g)", "172716",
        kcal: 231.0, p: 4.7, c: 26.1, f: 12.0, sat: 6.6, fib: 1.5, sug: 6.4,
        na: 266.0, k: 67.0, chol: 38.0, ca: 21.0, fe: 1.2, vc: 0.1, va: 117.0
    ),
    whole_food!(
        "Pancake", ["pancake"],
        "1 medium (40 g)", "175018",
        kcal: 91.0, p: 2.6, c: 11.3, f: 3.9, sat: 0.8, fib: 0.5, sug: 2.5,
        na: 176.0, k: 53.0, chol: 24.0, ca: 88.0, fe: 0.7, vc: 0.1, va: 22.0
    ),
    whole_food!(
        "Waffle", ["waffle"],
        "1 round (75 g)", "172793",
        kcal: 218.0, p: 5.9, c: 24.7, f: 10.6, sat: 2.1, fib: 1.3, sug: 4.2,
        na: 383.0, k: 119.0, chol: 52.0, ca: 191.0, fe: 1.7, vc: 0.3, va: 49.0
    ),
    // --- Nuts, Seeds & Legumes ---
    whole_food!(
        "Almonds", ["almond"],
        "1 oz / ~23 nuts (28 g)", "170567",
        kcal: 164.0, p: 6.0, c: 6.1, f: 14.2, sat: 1.1, fib: 3.5, sug: 1.2,
        na: 0.0, k: 208.0, chol: 0.0, ca: 76.0, fe: 1.1, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Walnuts", ["walnut"],
        "1 oz (28 g)", "170187",
        kcal: 185.0, p: 4.3, c: 3.9, f: 18.5, sat: 1.7, fib: 1.9, sug: 0.7,
        na: 1.0, k: 125.0, chol: 0.0, ca: 28.0, fe: 0.8, vc: 0.4, va: 0.0
    ),
    whole_food!(
        "Peanuts", ["peanut"],
        "1 oz (28 g)", "172430",
        kcal: 161.0, p: 7.3, c: 4.6, f: 14.0, sat: 1.8, fib: 2.4, sug: 1.3,
        na: 5.0, k: 200.0, chol: 0.0, ca: 26.0, fe: 1.3, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Peanut butter", ["peanut butter"],
        "2 tbsp (32 g)", "172470",
        kcal: 191.0, p: 7.1, c: 7.1, f: 16.4, sat: 3.3, fib: 1.6, sug: 3.4,
        na: 136.0, k: 179.0, chol: 0.0, ca: 16.0, fe: 0.6, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Hummus", ["hummus"],
        "2 tbsp (30 g)", "174289",
        kcal: 71.0, p: 2.2, c: 4.5, f: 5.1, sat: 0.7, fib: 1.6, sug: 0.2,
        na: 132.0, k: 87.0, chol: 0.0, ca: 12.0, fe: 0.7, vc: 0.0, va: 1.0
    ),
    whole_food!(
        "Black beans", ["black bean", "black beans"],
        "1 cup cooked (172 g)", "173735",
        kcal: 227.0, p: 15.2, c: 40.8, f: 0.9, sat: 0.2, fib: 15.0, sug: 0.6,
        na: 2.0, k: 611.0, chol: 0.0, ca: 46.0, fe: 3.6, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Lentils", ["lentil", "lentils"],
        "1 cup cooked (198 g)", "172421",
        kcal: 230.0, p: 17.9, c: 39.9, f: 0.8, sat: 0.1, fib: 15.6, sug: 3.6,
        na: 4.0, k: 731.0, chol: 0.0, ca: 38.0, fe: 6.6, vc: 3.0, va: 1.0
    ),
    whole_food!(
        "Olive oil", ["olive oil"],
        "1 tbsp (14 g)", "171413",
        kcal: 119.0, p: 0.0, c: 0.0, f: 13.5, sat: 1.9, fib: 0.0, sug: 0.0,
        na: 0.0, k: 0.0, chol: 0.0, ca: 0.0, fe: 0.1, vc: 0.0, va: 0.0
    ),
    // --- Beverages ---
    whole_food!(
        "Black coffee", ["coffee", "black coffee", "espresso", "americano", "iced coffee"],
        "1 cup brewed (240 ml)", "171890",
        kcal: 2.0, p: 0.3, c: 0.0, f: 0.0, sat: 0.0, fib: 0.0, sug: 0.0,
        na: 5.0, k: 116.0, chol: 0.0, ca: 5.0, fe: 0.0, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Caffe latte", ["latte", "caffe latte", "cafe latte", "iced latte", "flat white"],
        "12 fl oz (360 ml)", "171888",
        kcal: 150.0, p: 8.0, c: 12.0, f: 7.5, sat: 4.5, fib: 0.0, sug: 12.0,
        na: 110.0, k: 340.0, chol: 25.0, ca: 280.0, fe: 0.1, vc: 0.0, va: 110.0
    ),
    whole_food!(
        "Cappuccino", ["cappuccino"],
        "8 fl oz (240 ml)", "171887",
        kcal: 90.0, p: 5.0, c: 7.5, f: 4.5, sat: 2.8, fib: 0.0, sug: 7.5,
        na: 65.0, k: 220.0, chol: 15.0, ca: 175.0, fe: 0.1, vc: 0.0, va: 70.0
    ),
    whole_food!(
        "Tea", ["tea", "green tea", "black tea", "herbal tea"],
        "1 cup brewed (240 ml)", "171917",
        kcal: 2.0, p: 0.0, c: 0.7, f: 0.0, sat: 0.0, fib: 0.0, sug: 0.0,
        na: 7.0, k: 88.0, chol: 0.0, ca: 0.0, fe: 0.0, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Orange juice", ["orange juice"],
        "1 cup (248 g)", "169098",
        kcal: 112.0, p: 1.7, c: 25.8, f: 0.5, sat: 0.1, fib: 0.5, sug: 20.8,
        na: 2.0, k: 496.0, chol: 0.0, ca: 27.0, fe: 0.5, vc: 124.0, va: 25.0
    ),
    whole_food!(
        "Beer", ["beer"],
        "12 fl oz (355 ml)", "168746",
        kcal: 153.0, p: 1.6, c: 12.6, f: 0.0, sat: 0.0, fib: 0.0, sug: 0.0,
        na: 14.0, k: 96.0, chol: 0.0, ca: 14.0, fe: 0.1, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Wine", ["wine", "red wine", "white wine"],
        "5 fl oz (147 ml)", "173190",
        kcal: 125.0, p: 0.1, c: 3.8, f: 0.0, sat: 0.0, fib: 0.0, sug: 0.9,
        na: 6.0, k: 187.0, chol: 0.0, ca: 12.0, fe: 0.7, vc: 0.0, va: 0.0
    ),
    whole_food!(
        "Water", ["water", "sparkling water"],
        "1 cup (240 ml)", "173647",
        kcal: 0.0, p: 0.0, c: 0.0, f: 0.0, sat: 0.0, fib: 0.0, sug: 0.0,
        na: 9.0, k: 0.0, chol: 0.0, ca: 7.0, fe: 0.0, vc: 0.0, va: 0.0
    ),
    // --- Everyday Prepared Staples ---
    whole_food!(
        "Cheese pizza", ["pizza", "cheese pizza", "pizza slice"],
        "1 slice (107 g)", "173292",
        kcal: 285.0, p: 12.2, c: 35.7, f: 10.4, sat: 4.8, fib: 2.5, sug: 3.8,
        na: 640.0, k: 184.0, chol: 18.0, ca: 201.0, fe: 2.7, vc: 1.5, va: 72.0
    ),
    whole_food!(
        "Pepperoni pizza", ["pepperoni pizza"],
        "1 slice (113 g)", "173293",
        kcal: 313.0, p: 13.0, c: 35.1, f: 13.1, sat: 5.5, fib: 2.4, sug: 4.1,
        na: 760.0, k: 202.0, chol: 28.0, ca: 192.0, fe: 2.6, vc: 1.7, va: 78.0
    ),
    whole_food!(
        "Hamburger", ["burger", "hamburger"],
        "1 sandwich (110 g)", "170720",
        kcal: 279.0, p: 14.3, c: 32.0, f: 10.2, sat: 3.8, fib: 1.6, sug: 6.2,
        na: 487.0, k: 229.0, chol: 35.0, ca: 112.0, fe: 2.7, vc: 1.2, va: 6.0
    ),
    whole_food!(
        "Cheeseburger", ["cheeseburger"],
        "1 sandwich (119 g)", "170717",
        kcal: 313.0, p: 15.6, c: 33.2, f: 13.0, sat: 6.0, fib: 1.6, sug: 7.3,
        na: 684.0, k: 237.0, chol: 45.0, ca: 199.0, fe: 2.7, vc: 1.2, va: 45.0
    ),
    whole_food!(
        "French fries", ["french fries", "fries"],
        "1 medium serving (117 g)", "170698",
        kcal: 365.0, p: 4.0, c: 48.0, f: 17.0, sat: 2.7, fib: 4.4, sug: 0.4,
        na: 246.0, k: 677.0, chol: 0.0, ca: 21.0, fe: 1.0, vc: 5.5, va: 0.0
    ),
    whole_food!(
        "Dark chocolate", ["dark chocolate", "chocolate"],
        "1 oz (28 g)", "170273",
        kcal: 170.0, p: 2.2, c: 13.0, f: 12.1, sat: 7.0, fib: 3.1, sug: 6.8,
        na: 6.0, k: 203.0, chol: 1.0, ca: 21.0, fe: 3.4, vc: 0.0, va: 1.0
    ),
    whole_food!(
        "Donut", ["donut", "doughnut"],
        "1 medium glazed (60 g)", "172726",
        kcal: 253.0, p: 3.8, c: 29.8, f: 13.7, sat: 6.1, fib: 0.9, sug: 15.0,
        na: 205.0, k: 64.0, chol: 16.0, ca: 26.0, fe: 1.2, vc: 0.0, va: 7.0
    ),
    whole_food!(
        "Cookie", ["cookie", "chocolate chip cookie"],
        "1 medium (30 g)", "174979",
        kcal: 148.0, p: 1.7, c: 19.6, f: 7.2, sat: 2.6, fib: 0.7, sug: 10.6,
        na: 112.0, k: 48.0, chol: 10.0, ca: 11.0, fe: 0.9, vc: 0.0, va: 11.0
    ),
    whole_food!(
        "Ice cream", ["ice cream"],
        "1/2 cup (66 g)", "167575",
        kcal: 137.0, p: 2.3, c: 15.6, f: 7.3, sat: 4.5, fib: 0.5, sug: 14.0,
        na: 53.0, k: 131.0, chol: 29.0, ca: 84.0, fe: 0.1, vc: 0.4, va: 78.0
    ),
    whole_food!(
        "Honey", ["honey"],
        "1 tbsp (21 g)", "169640",
        kcal: 64.0, p: 0.1, c: 17.3, f: 0.0, sat: 0.0, fib: 0.0, sug: 17.2,
        na: 1.0, k: 11.0, chol: 0.0, ca: 1.0, fe: 0.1, vc: 0.1, va: 0.0
    ),
];

const IGNORED_QUALIFIERS: &[&str] = &[
    "a", "an", "bowl", "can", "cup", "fresh", "glass", "large", "medium", "of", "organic", "piece",
    "plain", "raw", "regular", "ripe", "serving", "slice", "small", "whole",
];

fn normalize_words(raw: &str) -> Vec<String> {
    raw.chars()
        .flat_map(char::to_lowercase)
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}

fn singularize(word: &str) -> String {
    if matches!(
        word,
        "fries"
            | "oats"
            | "grapes"
            | "chips"
            | "peas"
            | "lentils"
            | "chickpeas"
            | "beans"
            | "hummus"
    ) {
        return word.to_owned();
    }
    if word.len() > 4 && word.ends_with("ies") {
        return format!("{}y", &word[..word.len() - 3]);
    }
    if word.len() > 4
        && (word.ends_with("oes")
            || word.ends_with("ches")
            || word.ends_with("shes")
            || word.ends_with("xes"))
    {
        return word[..word.len() - 2].to_owned();
    }
    if word.len() > 3 && word.ends_with('s') && !word.ends_with("ss") {
        return word[..word.len() - 1].to_owned();
    }
    word.to_owned()
}

fn build_nutrition(entry: &UsdaWholeFood) -> Vec<food::NutritionInfo> {
    let pairs = [
        (NutrientType::Calories, entry.calories),
        (NutrientType::Protein, entry.protein),
        (NutrientType::TotalCarbs, entry.carbs),
        (NutrientType::TotalFat, entry.fat),
        (NutrientType::SaturatedFat, entry.saturated_fat),
        (NutrientType::DietaryFiber, entry.fiber),
        (NutrientType::Sugars, entry.sugars),
        (NutrientType::Sodium, entry.sodium_mg),
        (NutrientType::Potassium, entry.potassium_mg),
        (NutrientType::Cholesterol, entry.cholesterol_mg),
        (NutrientType::Calcium, entry.calcium_mg),
        (NutrientType::Iron, entry.iron_mg),
        (NutrientType::VitaminC, entry.vitamin_c_mg),
        (NutrientType::VitaminA, entry.vitamin_a_mcg),
    ];
    pairs
        .into_iter()
        .filter(|(kind, value)| {
            *value > 0.0
                || matches!(
                    kind,
                    NutrientType::Calories
                        | NutrientType::Protein
                        | NutrientType::TotalCarbs
                        | NutrientType::TotalFat
                )
        })
        .map(|(kind, value)| food::NutritionInfo {
            nutrient_type: kind as i32,
            value,
        })
        .collect()
}

fn whole_food_to_lookup(entry: &UsdaWholeFood) -> FoodLookup {
    FoodLookup {
        item_name: entry.name.to_owned(),
        brand: String::new(),
        barcode: format!("usda:{}", entry.fdc_id),
        serving_size: entry.serving_size.to_owned(),
        ingredients: Vec::new(),
        nutrition: build_nutrition(entry),
    }
}

/// Instant lookup in the embedded USDA SR Legacy / Foundation whole-food table.
pub fn lookup_whole_food(query: &str) -> Option<FoodLookup> {
    let words = normalize_words(query);
    if words.is_empty() {
        return None;
    }
    let exact = words
        .iter()
        .map(|w| singularize(w))
        .collect::<Vec<_>>()
        .join(" ");
    if let Some(found) = WHOLE_FOODS
        .iter()
        .find(|entry| entry.aliases.contains(&exact.as_str()))
    {
        return Some(whole_food_to_lookup(found));
    }

    // Retry after stripping non-distinguishing size/freshness qualifiers
    // ("medium fresh apple" -> "apple", "large raw egg" -> "egg").
    let stripped = words
        .iter()
        .filter(|w| !IGNORED_QUALIFIERS.contains(&w.as_str()))
        .map(|w| singularize(w))
        .collect::<Vec<_>>()
        .join(" ");
    if !stripped.is_empty() && stripped != exact {
        if let Some(found) = WHOLE_FOODS
            .iter()
            .find(|entry| entry.aliases.contains(&stripped.as_str()))
        {
            return Some(whole_food_to_lookup(found));
        }
    }
    None
}

// --- Live USDA FoodData Central Survey (FNDDS) fallback ---------------------

#[derive(Deserialize)]
struct FdcSearchResponse {
    #[serde(default)]
    foods: Vec<FdcFood>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FdcFood {
    #[serde(default)]
    fdc_id: u64,
    #[serde(default)]
    description: String,
    #[serde(default)]
    data_type: String,
    #[serde(default)]
    food_nutrients: Vec<FdcNutrient>,
    #[serde(default)]
    food_measures: Vec<FdcMeasure>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FdcNutrient {
    #[serde(default)]
    nutrient_number: String,
    #[serde(default)]
    value: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FdcMeasure {
    #[serde(default)]
    dissemination_text: String,
    #[serde(default)]
    gram_weight: Option<f64>,
}

/// USDA nutrient numbers -> Cosmos `NutrientType` (values are already in kcal,
/// g, mg, or mcg matching Cosmos's unit convention).
const FDC_NUTRIENT_MAP: &[(NutrientType, &str)] = &[
    (NutrientType::Calories, "208"),
    (NutrientType::Protein, "203"),
    (NutrientType::TotalCarbs, "205"),
    (NutrientType::TotalFat, "204"),
    (NutrientType::SaturatedFat, "606"),
    (NutrientType::TransFat, "605"),
    (NutrientType::MonounsaturatedFat, "645"),
    (NutrientType::PolyunsaturatedFat, "646"),
    (NutrientType::DietaryFiber, "291"),
    (NutrientType::Sugars, "269"),
    (NutrientType::Sodium, "307"),
    (NutrientType::Potassium, "306"),
    (NutrientType::Cholesterol, "601"),
    (NutrientType::Calcium, "301"),
    (NutrientType::Iron, "303"),
    (NutrientType::VitaminC, "401"),
    (NutrientType::VitaminA, "320"),
];

const UNREQUESTED_PREPARATION_PENALTIES: &[&str] = &[
    "babyfood", "benedict", "candied", "chips", "creamed", "deviled", "dried", "frozen", "juice",
    "pie", "powder", "sauce", "strudel",
];

/// Query USDA FoodData Central `Survey (FNDDS)` / `Foundation` / `SR Legacy`
/// for an unbranded or prepared food not in our built-in whole-food table.
pub async fn lookup_fndds(query: &str) -> Result<FoodLookup, BackendError> {
    let api_key = std::env::var("COSMOS_USDA_FDC_API_KEY")
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| FDC_DEMO_KEY.to_owned());
    lookup_fndds_at(query, FDC_SEARCH_ENDPOINT, &api_key).await
}

async fn lookup_fndds_at(
    query: &str,
    endpoint: &str,
    api_key: &str,
) -> Result<FoodLookup, BackendError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(BackendError::NoResult);
    }
    let url = format!("{endpoint}?api_key={api_key}");
    let body = serde_json::json!({
        "query": trimmed,
        "dataType": ["Survey (FNDDS)", "Foundation", "SR Legacy"],
        "pageSize": 8,
    });
    let response: FdcSearchResponse = http()
        .post(url)
        .header("User-Agent", USER_AGENT)
        .json(&body)
        .send()
        .await
        .map_err(|_| BackendError::Unavailable)?
        .error_for_status()
        .map_err(|_| BackendError::Unavailable)?
        .json()
        .await
        .map_err(|_| BackendError::Unavailable)?;

    select_best_fdc_hit(trimmed, response.foods).ok_or(BackendError::NoResult)
}

fn score_fdc_food(food: &FdcFood, query_tokens: &HashSet<String>) -> i32 {
    if food.description.trim().is_empty() {
        return i32::MIN;
    }
    let desc_words: Vec<String> = normalize_words(&food.description)
        .into_iter()
        .map(|w| singularize(&w))
        .collect();
    let desc_set: HashSet<&str> = desc_words.iter().map(String::as_str).collect();
    let matched = query_tokens
        .iter()
        .filter(|token| desc_set.contains(token.as_str()))
        .count();
    if matched == 0 {
        return i32::MIN;
    }

    let mut score = (matched as i32) * 30;
    if matched == query_tokens.len() {
        score += 25;
    }
    if food.data_type == "Survey (FNDDS)" {
        score += 12;
    }
    if desc_set.contains("raw") || desc_set.contains("plain") || desc_set.contains("nfs") {
        score += 10;
    }
    for penalty in UNREQUESTED_PREPARATION_PENALTIES {
        if desc_set.contains(*penalty) && !query_tokens.contains(*penalty) {
            score -= 22;
        }
    }
    let extra_words = desc_words.len().saturating_sub(matched);
    score -= (extra_words as i32) * 3;
    score
}

fn best_measure(measures: &[FdcMeasure]) -> Option<(String, f64)> {
    let mut best: Option<(i32, String, f64)> = None;
    for measure in measures {
        let Some(grams) = measure.gram_weight.filter(|g| g.is_finite() && *g > 0.0) else {
            continue;
        };
        let label = measure.dissemination_text.trim();
        let lower = label.to_ascii_lowercase();
        if lower.contains("linear inch") || lower.contains("surface inch") {
            continue;
        }
        let rank = if lower.starts_with("1 medium")
            || lower.starts_with("1 serving")
            || lower.starts_with("1 sandwich")
            || lower.starts_with("1 bowl")
            || lower.starts_with("1 burrito")
            || lower.starts_with("1 taco")
            || lower.starts_with("1 wrap")
        {
            60
        } else if lower.starts_with("1 piece")
            || lower.starts_with("1 slice")
            || lower.starts_with("1 cup")
            || lower.starts_with("1 patty")
            || lower.starts_with("1 fillet")
        {
            50
        } else if lower.starts_with("1 large")
            || lower.starts_with("1 small")
            || (lower.starts_with("1 ")
                && !lower.contains("package")
                && !lower.contains("oz")
                && !lower.contains("tsp")
                && !lower.contains("tbsp"))
        {
            40
        } else if lower.starts_with("quantity not specified") {
            30
        } else if lower.contains("1 oz") || lower.contains("1 tbsp") || lower.contains("1 tsp") {
            10
        } else {
            20
        };
        let display = if lower.starts_with("quantity not specified") || label.is_empty() {
            format!("1 serving ({:.0} g)", grams)
        } else {
            format!("{label} ({:.0} g)", grams)
        };
        if best
            .as_ref()
            .is_none_or(|(best_rank, _, _)| rank > *best_rank)
        {
            best = Some((rank, display, grams));
        }
    }
    best.map(|(_, label, grams)| (label, grams))
}

fn select_best_fdc_hit(query: &str, foods: Vec<FdcFood>) -> Option<FoodLookup> {
    let query_tokens: HashSet<String> = normalize_words(query)
        .into_iter()
        .filter(|w| !IGNORED_QUALIFIERS.contains(&w.as_str()))
        .map(|w| singularize(&w))
        .collect();
    if query_tokens.is_empty() {
        return None;
    }

    let best = foods
        .into_iter()
        .filter_map(|food| {
            let score = score_fdc_food(&food, &query_tokens);
            (score > 0).then_some((score, food))
        })
        .max_by_key(|(score, _)| *score)?
        .1;

    let (serving_size, scale) = match best_measure(&best.food_measures) {
        Some((label, grams)) => (label, grams / 100.0),
        None => ("100 g".to_owned(), 1.0),
    };

    let mut nutrition = Vec::new();
    for (kind, number) in FDC_NUTRIENT_MAP {
        if let Some(per_100g) = best
            .food_nutrients
            .iter()
            .find(|n| n.nutrient_number == *number)
            .and_then(|n| n.value)
            .filter(|v| v.is_finite() && *v >= 0.0)
        {
            let scaled = (per_100g * scale * 10.0).round() / 10.0;
            nutrition.push(food::NutritionInfo {
                nutrient_type: *kind as i32,
                value: scaled as f32,
            });
        }
    }
    if nutrition.is_empty() {
        return None;
    }

    Some(FoodLookup {
        item_name: best.description.trim().to_owned(),
        brand: String::new(),
        barcode: format!("usda:{}", best.fdc_id),
        serving_size,
        ingredients: Vec::new(),
        nutrition,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_food_table_resolves_plurals_and_qualifiers_with_real_macros() {
        let apple = lookup_whole_food("apples").expect("apples resolves");
        assert_eq!(apple.item_name, "Apple");
        assert_eq!(apple.serving_size, "1 medium (182 g)");
        let find = |kind: NutrientType| {
            apple
                .nutrition
                .iter()
                .find(|n| n.nutrient_type == kind as i32)
                .map(|n| n.value)
        };
        assert_eq!(find(NutrientType::Calories), Some(95.0));
        assert_eq!(find(NutrientType::TotalCarbs), Some(25.1));
        assert_eq!(find(NutrientType::DietaryFiber), Some(4.4));

        let fresh_apple = lookup_whole_food("fresh medium apples").expect("qualifier stripped");
        assert_eq!(fresh_apple.item_name, "Apple");

        let eggs = lookup_whole_food("boiled eggs").expect("boiled eggs resolves");
        assert_eq!(eggs.item_name, "Egg");
        assert!(
            eggs.nutrition
                .iter()
                .any(|n| n.nutrient_type == NutrientType::Protein as i32 && n.value > 5.0)
        );
    }

    #[test]
    fn fndds_scoring_prefers_plain_food_and_scales_household_portion() {
        let hits: Vec<FdcFood> = serde_json::from_value(serde_json::json!([
            {
                "fdcId": 1,
                "description": "Apple, candied",
                "dataType": "Survey (FNDDS)",
                "foodMeasures": [{ "disseminationText": "1 apple, any size", "gramWeight": 320.0 }],
                "foodNutrients": [{ "nutrientNumber": "208", "value": 134.0 }]
            },
            {
                "fdcId": 2,
                "description": "Apple, raw",
                "dataType": "Survey (FNDDS)",
                "foodMeasures": [
                    { "disseminationText": "1 slice", "gramWeight": 25.0 },
                    { "disseminationText": "1 medium", "gramWeight": 200.0 }
                ],
                "foodNutrients": [
                    { "nutrientNumber": "208", "value": 61.0 },
                    { "nutrientNumber": "203", "value": 0.17 },
                    { "nutrientNumber": "205", "value": 14.8 },
                    { "nutrientNumber": "204", "value": 0.15 }
                ]
            }
        ]))
        .unwrap();

        let selected = select_best_fdc_hit("apple", hits).expect("selects raw apple");
        assert_eq!(selected.item_name, "Apple, raw");
        assert_eq!(selected.serving_size, "1 medium (200 g)");
        let kcal = selected
            .nutrition
            .iter()
            .find(|n| n.nutrient_type == NutrientType::Calories as i32)
            .unwrap()
            .value;
        assert_eq!(kcal, 122.0);
        let carbs = selected
            .nutrition
            .iter()
            .find(|n| n.nutrient_type == NutrientType::TotalCarbs as i32)
            .unwrap()
            .value;
        assert_eq!(carbs, 29.6);
    }
}
