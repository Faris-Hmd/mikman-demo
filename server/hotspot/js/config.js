var CONFIG = {
    brandName: "شبكة جامعة النيلين",
    announcement: "",
    academicLinks: [
        { label: "موقع الجامعة", url: "https://neelain.edu.sd" },
        { label: "التعليم الإلكتروني", url: "https://elearning.neelain.edu.sd" }
    ],
    supportName: "فارس حمد",
    supportPhone: "+249966626693"
};

function applyTheme(theme) {
    if (theme === "dark") {
        document.documentElement.classList.add("dark-theme");
        document.documentElement.classList.remove("light-theme");
    } else {
        document.documentElement.classList.add("light-theme");
        document.documentElement.classList.remove("dark-theme");
    }
}

// Immediately apply saved theme on initial script parse to prevent flash
(function() {
    var saved = localStorage.getItem("portal_theme") || "light";
    applyTheme(saved);
})();

document.addEventListener("DOMContentLoaded", function () {
    var savedTheme = localStorage.getItem("portal_theme") || "light";
    applyTheme(savedTheme);

    var toggleBtn = document.getElementById("theme-toggle-btn");
    if (toggleBtn) {
        toggleBtn.addEventListener("click", function() {
            var isDark = document.documentElement.classList.contains("dark-theme");
            var nextTheme = isDark ? "light" : "dark";
            applyTheme(nextTheme);
            localStorage.setItem("portal_theme", nextTheme);
        });
    }

    if (document.title && document.title.indexOf(" - ") !== -1) {
        var parts = document.title.split(" - ");
        parts[0] = CONFIG.brandName;
        document.title = parts.join(" - ");
    }
    var brandEls = document.querySelectorAll(".brand-name");
    for (var i = 0; i < brandEls.length; i++) {
        brandEls[i].textContent = CONFIG.brandName;
    }
    var annBox = document.getElementById("campus-announcement");
    var annTrack = document.getElementById("campus-announcement-track");
    var annText = document.getElementById("campus-announcement-text");
    if (annBox && (annTrack || annText)) {
        if (CONFIG.announcement && CONFIG.announcement.trim()) {
            var msg = CONFIG.announcement.trim();
            if (annTrack) {
                var chunk = msg + " \u00A0\u2022\u00A0 " + msg + " \u00A0\u2022\u00A0 " + msg + " \u00A0\u2022\u00A0 ";
                annTrack.innerHTML = "";
                var s1 = document.createElement("span");
                s1.className = "campus-ticker-item";
                s1.textContent = chunk;
                var s2 = document.createElement("span");
                s2.className = "campus-ticker-item";
                s2.setAttribute("aria-hidden", "true");
                s2.textContent = chunk;
                annTrack.appendChild(s1);
                annTrack.appendChild(s2);
            } else if (annText) {
                annText.textContent = msg;
            }
            annBox.style.display = "flex";
        } else {
            annBox.style.display = "none";
        }
    }
    var linksRow = document.querySelector(".academic-links-row");
    var linksBox = document.querySelector(".academic-links");
    if (linksRow && Array.isArray(CONFIG.academicLinks)) {
        if (CONFIG.academicLinks.length > 0) {
            linksRow.innerHTML = "";
            for (var j = 0; j < CONFIG.academicLinks.length; j++) {
                var item = CONFIG.academicLinks[j];
                var a = document.createElement("a");
                a.href = item.url;
                a.target = "_blank";
                a.className = "academic-link-pill";
                a.textContent = item.label;
                linksRow.appendChild(a);
            }
            if (linksBox) linksBox.style.display = "block";
        } else if (linksBox) {
            linksBox.style.display = "none";
        }
    }
    var supportNameEls = document.querySelectorAll(".support-name");
    for (var i = 0; i < supportNameEls.length; i++) {
        supportNameEls[i].textContent = CONFIG.supportName;
    }
    var supportPhoneLinks = document.querySelectorAll(".support-phone-link");
    for (var i = 0; i < supportPhoneLinks.length; i++) {
        supportPhoneLinks[i].href = "tel:" + CONFIG.supportPhone;
    }
    var passwordInput = document.querySelector("input[name='password']");
    if (passwordInput) {
        passwordInput.focus();
    }
});
