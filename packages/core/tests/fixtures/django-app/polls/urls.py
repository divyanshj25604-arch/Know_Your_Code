from django.urls import path, re_path
from . import views

urlpatterns = [
    path("", views.index, name="index"),
    path("<int:question_id>/", views.DetailView.as_view(), name="detail"),
    re_path(r"^archive/(?P<year>[0-9]{4})/$", views.archive),
]
